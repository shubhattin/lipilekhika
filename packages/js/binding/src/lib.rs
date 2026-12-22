use lipilekhika::scripts::Script;
use lipilekhika::typing::TypingContext;
use napi::bindgen_prelude::{Array, FromNapiValue, Result, Uint32Array};
use napi::{Env, Error, JsString, JsValue, Status, sys};
use napi_derive::napi;
use std::cell::RefCell;
use std::collections::HashMap;
use std::mem::MaybeUninit;
use std::str::FromStr;

/// Texts up to this length (UTF-16 units) are read into a buffer on the stack
const STACK_UTF16_LEN: usize = 1024;
/// `take_key` with no key (an empty string)
const EMPTY_KEY_SENTINEL: u32 = u32::MAX;

fn check(status: sys::napi_status, message: &str) -> Result<()> {
    if status == sys::Status::napi_ok {
        Ok(())
    } else {
        Err(Error::new(Status::from(status), message))
    }
}

/// Calls `f` with the UTF-16 units of a JS string
fn with_js_units<R>(env: Env, val: JsString<'_>, f: impl FnOnce(&[u16]) -> R) -> Result<R> {
    let raw_env = env.raw();
    let raw_val = val.raw();
    let mut stack = [MaybeUninit::<u16>::uninit(); STACK_UTF16_LEN];
    let mut written: usize = 0;
    // SAFETY: the buffer has the given size. (Not a string is an error status.)
    let status = unsafe {
        sys::napi_get_value_string_utf16(
            raw_env,
            raw_val,
            stack.as_mut_ptr().cast(),
            STACK_UTF16_LEN,
            &mut written,
        )
    };
    check(
        status,
        if status == sys::Status::napi_string_expected {
            "text must be a string"
        } else {
            "failed to read JS string"
        },
    )?;
    // At most `bufsize - 1` units and a NUL are written, so with less than that it is all of it.
    if written < STACK_UTF16_LEN - 1 {
        // SAFETY: `napi_get_value_string_utf16` initialized `written` units.
        return Ok(f(unsafe {
            std::slice::from_raw_parts(stack.as_ptr().cast::<u16>(), written)
        }));
    }

    let mut len: usize = 0;
    // SAFETY: without a buffer only the length is returned.
    let status = unsafe {
        sys::napi_get_value_string_utf16(raw_env, raw_val, std::ptr::null_mut(), 0, &mut len)
    };
    check(status, "failed to query JS string length")?;
    let mut heap = Vec::<u16>::with_capacity(len + 1);
    // SAFETY: the buffer has the given size, `written` units of it are then initialized.
    let status = unsafe {
        sys::napi_get_value_string_utf16(raw_env, raw_val, heap.as_mut_ptr(), len + 1, &mut written)
    };
    check(status, "failed to read JS string into heap buffer")?;
    // SAFETY: as above.
    unsafe { heap.set_len(written) };
    Ok(f(&heap))
}

/// (The engine makes it a one-byte string by itself if it can be one.)
fn create_js_string<'e>(env: &'e Env, units: &[u16]) -> Result<JsString<'e>> {
    let mut value = std::ptr::null_mut();
    // SAFETY: `units` is valid for its length, `value` is set if the status is ok.
    unsafe {
        let status = sys::napi_create_string_utf16(
            env.raw(),
            units.as_ptr(),
            units.len() as isize,
            &mut value,
        );
        check(status, "failed to create JS string")?;
        JsString::from_napi_value(env.raw(), value)
    }
}

fn transliterate_js_string<'e>(
    env: &'e Env,
    text: JsString<'_>,
    from: Script,
    to: Script,
    options: Option<&lipilekhika::CustomOptions>,
) -> Result<JsString<'e>> {
    with_js_units(*env, text, |units| {
        create_js_string(
            env,
            &lipilekhika::transliterate_utf16(units, from, to, options),
        )
    })?
}

fn script_from_id(id: u8, role: &str) -> Result<Script> {
    Script::from_id(id).ok_or_else(|| Error::from_reason(format!("invalid {role} script id: {id}")))
}

fn parse_trans_options(
    trans_options: Option<HashMap<String, bool>>,
) -> Result<Option<lipilekhika::CustomOptions>> {
    match trans_options {
        None => Ok(None),
        Some(map) => {
            let mut options = lipilekhika::CustomOptions::default();
            for (key, value) in map {
                // same message as the WASM and JS backends
                options
                    .try_set(&key, value)
                    .map_err(|_| Error::from_reason(format!("unknown trans_options key: {key}")))?;
            }
            Ok(Some(options))
        }
    }
}

#[napi(object)]
pub struct TypingContextOptionsInput {
    /// A JS number, see [`clear_time_ms_from_js`]
    #[napi(js_name = "auto_context_clear_time_ms")]
    pub auto_context_clear_time_ms: Option<f64>,
    #[napi(js_name = "use_native_numerals")]
    pub use_native_numerals: Option<bool>,
    #[napi(js_name = "include_inherent_vowel")]
    pub include_inherent_vowel: Option<bool>,
}

#[napi(object)]
pub struct TypingDiffOutput {
    /// In UTF-16 code units (like JS `string.length`), not code points as in the Rust crate
    #[napi(js_name = "to_delete_chars_count")]
    pub to_delete_chars_count: u32,
    #[napi(js_name = "diff_add_text")]
    pub diff_add_text: String,
    #[napi(js_name = "context_length")]
    pub context_length: u32,
}

/// A typing context and where [`take_key`] writes the diff of a key. `node.ts` reads it there,
/// which is much faster than a value made by an N-API call for each part of it.
struct TypingState {
    context: TypingContext,
    /// the deleted count, the context length, the length of the text and its units
    diff_buffer: Option<Uint32Array>,
}

/// The numbers before the text in `diff_buffer`
const DIFF_TEXT_START: usize = 3;

/// Typing contexts by their ids. (There can be many: the ones that JS dropped stay until the next
/// garbage collection.)
struct Contexts {
    states: Vec<Option<TypingState>>,
    /// the ids of the empty places
    free: Vec<usize>,
}

thread_local! {
    /// The contexts of the JS instances of this thread. [`take_key`] gets the id of one: to find
    /// what belongs to a JS object is a third of the time of a key.
    static CONTEXTS: RefCell<Contexts> = const {
        RefCell::new(Contexts {
            states: Vec::new(),
            free: Vec::new(),
        })
    };
}

#[napi]
pub struct NativeTypingContext {
    id: usize,
}

impl Drop for NativeTypingContext {
    fn drop(&mut self) {
        // (the state is dropped after the borrow ends. At the end of the thread the contexts can
        // be gone already.)
        let _state = CONTEXTS.try_with(|contexts| {
            let mut contexts = contexts.try_borrow_mut().ok()?;
            contexts.free.push(self.id);
            contexts.states.get_mut(self.id)?.take()
        });
    }
}

/// Calls `f` with the context `id`, an error if there is none
#[inline]
fn with_state<R>(id: usize, f: impl FnOnce(&mut TypingState) -> Result<R>) -> Result<R> {
    CONTEXTS.with_borrow_mut(|contexts| match contexts.states.get_mut(id) {
        Some(Some(state)) => f(state),
        _ => Err(Error::from_reason("no such typing context")),
    })
}

/// Converts a JS auto clear time to the context's `u64`. The JS wrapper (`createTypingContext` of
/// `lipilekhika/node`) has already rejected a negative time and `NaN`; `Infinity` never clears,
/// fractions round down (the elapsed time is in whole milliseconds).
fn clear_time_ms_from_js(ms: f64) -> u64 {
    if ms.is_nan() {
        u64::MAX
    } else {
        // `as` saturates: negative -> 0, too large / `Infinity` -> `u64::MAX`
        ms as u64
    }
}

// Kept for direct `.node` callers; `node.ts` uses `transliterate_by_id*`.
#[napi]
pub fn transliterate(
    text: String,
    from: String,
    to: String,
    trans_options: Option<HashMap<String, bool>>,
) -> Result<String> {
    let from_script = Script::from_str(&from)
        .map_err(|e| Error::from_reason(format!("invalid from script: {e}")))?;
    let to_script =
        Script::from_str(&to).map_err(|e| Error::from_reason(format!("invalid to script: {e}")))?;

    let trans_options = parse_trans_options(trans_options)?;

    Ok(
        lipilekhika::transliterate(&text, from_script, to_script, trans_options.as_ref())
            .into_owned(),
    )
}

#[napi]
pub fn transliterate_by_id_plain<'e>(
    env: &'e Env,
    text: JsString<'_>,
    from_id: u8,
    to_id: u8,
) -> Result<JsString<'e>> {
    let from_script = script_from_id(from_id, "from")?;
    let to_script = script_from_id(to_id, "to")?;
    transliterate_js_string(env, text, from_script, to_script, None)
}

#[napi]
pub fn transliterate_by_id<'e>(
    env: &'e Env,
    text: JsString<'_>,
    from_id: u8,
    to_id: u8,
    trans_options: Option<HashMap<String, bool>>,
) -> Result<JsString<'e>> {
    let from_script = script_from_id(from_id, "from")?;
    let to_script = script_from_id(to_id, "to")?;
    let trans_options = parse_trans_options(trans_options)?;
    transliterate_js_string(env, text, from_script, to_script, trans_options.as_ref())
}

#[napi]
pub fn transliterate_many_by_id<'e>(
    env: &'e Env,
    texts: Array<'_>,
    from_id: u8,
    to_id: u8,
    trans_options: Option<HashMap<String, bool>>,
) -> Result<Array<'e>> {
    let from_script = script_from_id(from_id, "from")?;
    let to_script = script_from_id(to_id, "to")?;
    let trans_options = parse_trans_options(trans_options)?;
    let len = texts.len();
    let mut out_arr = env.create_array(len)?;
    for i in 0..len {
        let item: JsString<'_> = texts
            .get(i)?
            .ok_or_else(|| Error::from_reason("expected string element in array"))?;
        out_arr.set(
            i,
            transliterate_js_string(env, item, from_script, to_script, trans_options.as_ref())?,
        )?;
    }
    Ok(out_arr)
}

#[napi]
impl NativeTypingContext {
    #[napi(constructor)]
    pub fn new(
        typing_lang: String,
        options: Option<TypingContextOptionsInput>,
        diff_buffer: Option<Uint32Array>,
    ) -> Result<Self> {
        let typing_options = options.map(|opts| lipilekhika::typing::TypingContextOptions {
            auto_context_clear_time_ms: opts
                .auto_context_clear_time_ms
                .map(clear_time_ms_from_js)
                .unwrap_or(lipilekhika::typing::DEFAULT_AUTO_CONTEXT_CLEAR_TIME_MS),
            use_native_numerals: opts
                .use_native_numerals
                .unwrap_or(lipilekhika::typing::DEFAULT_USE_NATIVE_NUMERALS),
            include_inherent_vowel: opts
                .include_inherent_vowel
                .unwrap_or(lipilekhika::typing::DEFAULT_INCLUDE_INHERENT_VOWEL),
        });

        let typing_script = Script::from_str(&typing_lang).map_err(|e| {
            Error::from_reason(format!("invalid typing_lang script {typing_lang:?}: {e}"))
        })?;

        if diff_buffer
            .as_ref()
            .is_some_and(|buffer| buffer.len() < DIFF_TEXT_START)
        {
            return Err(Error::from_reason("diff_buffer is too small"));
        }
        let state = Some(TypingState {
            context: TypingContext::new(typing_script, typing_options),
            diff_buffer,
        });
        let id = CONTEXTS.with_borrow_mut(|contexts| {
            let id = contexts.free.pop().unwrap_or_else(|| {
                contexts.states.push(None);
                contexts.states.len() - 1
            });
            contexts.states[id] = state;
            id
        });
        Ok(Self { id })
    }

    /// The id for [`take_key`]
    #[napi]
    pub fn id(&self) -> u32 {
        self.id as u32
    }

    #[napi(js_name = "clear_context")]
    pub fn clear_context(&self) -> Result<()> {
        self.with_context(TypingContext::clear_context)
    }

    // Kept for direct `.node` callers; `node.ts` uses `take_key`.
    #[napi(js_name = "take_key_input")]
    pub fn take_key_input(&self, key: String) -> Result<TypingDiffOutput> {
        self.with_context(|context| {
            let (deleted, text, context_length) = diff_of_key(context, key.chars().next());
            TypingDiffOutput {
                to_delete_chars_count: deleted as u32,
                diff_add_text: text.to_owned(),
                context_length: context_length as u32,
            }
        })
    }

    #[napi(js_name = "update_use_native_numerals")]
    pub fn update_use_native_numerals(&self, use_native_numerals: bool) -> Result<()> {
        self.with_context(|context| context.update_use_native_numerals(use_native_numerals))
    }

    #[napi(js_name = "update_include_inherent_vowel")]
    pub fn update_include_inherent_vowel(&self, include_inherent_vowel: bool) -> Result<()> {
        self.with_context(|context| context.update_include_inherent_vowel(include_inherent_vowel))
    }

    #[napi(js_name = "get_use_native_numerals")]
    pub fn get_use_native_numerals(&self) -> Result<bool> {
        self.with_context(|context| context.get_use_native_numerals())
    }

    #[napi(js_name = "get_include_inherent_vowel")]
    pub fn get_include_inherent_vowel(&self) -> Result<bool> {
        self.with_context(|context| context.get_include_inherent_vowel())
    }

    #[napi(js_name = "get_normalized_script")]
    pub fn get_normalized_script(&self) -> Result<String> {
        self.with_context(|context| context.get_normalized_script().to_owned())
    }

    fn with_context<R>(&self, f: impl FnOnce(&mut TypingContext) -> R) -> Result<R> {
        with_state(self.id, |state| Ok(f(&mut state.context)))
    }
}

/// Gives the key of the code point `key` to the context `id` (`NativeTypingContext.id()`) and
/// writes the diff to its `diff_buffer`. A text that does not fit there is returned.
#[napi]
pub fn take_key<'e>(env: &'e Env, id: u32, key: u32) -> Result<Option<JsString<'e>>> {
    with_state(id as usize, |state| {
        let Some(buffer) = &mut state.diff_buffer else {
            return Err(Error::from_reason("the context has no diff_buffer"));
        };
        let key = (key != EMPTY_KEY_SENTINEL)
            .then(|| char::from_u32(key).unwrap_or(char::REPLACEMENT_CHARACTER));
        let (deleted, text, context_length) = diff_of_key(&mut state.context, key);
        // SAFETY: JS runs on this thread, nothing else reads or writes the buffer meanwhile.
        let (counts, units) = unsafe { buffer.as_mut() }.split_at_mut(DIFF_TEXT_START);
        let mut len = 0;
        for unit in text.encode_utf16() {
            if let Some(place) = units.get_mut(len) {
                *place = u32::from(unit);
            }
            len += 1;
        }
        counts.copy_from_slice(&[deleted as u32, context_length as u32, len as u32]);
        if len <= units.len() {
            return Ok(None);
        }
        let units: Vec<u16> = text.encode_utf16().collect();
        create_js_string(env, &units).map(Some)
    })
}

/// The diff of a key, the deleted count is in UTF-16 units. No key (an empty string) changes
/// nothing.
fn diff_of_key(context: &mut TypingContext, key: Option<char>) -> (usize, &str, usize) {
    match key {
        Some(key) => context.take_key_input_char_utf16(key),
        None => (0, "", context.take_key_input("").context_length),
    }
}
