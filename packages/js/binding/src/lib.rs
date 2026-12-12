use lipilekhika::scripts::Script;
use napi::bindgen_prelude::{Array, Result, Uint32ArraySlice};
use napi::{Env, Error, JsString, JsValue, Status, sys};
use napi_derive::napi;
use std::collections::HashMap;
use std::mem::MaybeUninit;
use std::str::FromStr;

const STACK_STR_BUF_LEN: usize = 1024;
const EMPTY_KEY_SENTINEL: u32 = u32::MAX;

/// Reads a JS string into a stack buffer in a single N-API call when it fits, falling back to a
/// heap buffer for longer strings.
///
/// `napi_get_value_string_utf8` only writes complete UTF-8 scalar values (at most 4 bytes) plus a
/// trailing NUL byte, so `written + 4 < STACK_STR_BUF_LEN` guarantees the entire string fit.
fn with_js_str<R>(env: Env, val: JsString<'_>, f: impl FnOnce(&str) -> R) -> Result<R> {
    let raw_env = env.raw();
    let raw_val = val.raw();
    let mut stack_buf = [MaybeUninit::<u8>::uninit(); STACK_STR_BUF_LEN];
    let mut written: usize = 0;
    let status = unsafe {
        sys::napi_get_value_string_utf8(
            raw_env,
            raw_val,
            stack_buf.as_mut_ptr().cast(),
            STACK_STR_BUF_LEN,
            &mut written,
        )
    };
    if status != sys::Status::napi_ok {
        return Err(Error::from_status(Status::from(status)));
    }
    if written + 4 < STACK_STR_BUF_LEN {
        // Safety: `napi_get_value_string_utf8` initialized `written` valid UTF-8 bytes.
        let bytes = unsafe { std::slice::from_raw_parts(stack_buf.as_ptr().cast::<u8>(), written) };
        let s = unsafe { std::str::from_utf8_unchecked(bytes) };
        return Ok(f(s));
    }

    let mut full_len: usize = 0;
    let status = unsafe {
        sys::napi_get_value_string_utf8(raw_env, raw_val, std::ptr::null_mut(), 0, &mut full_len)
    };
    if status != sys::Status::napi_ok {
        return Err(Error::from_status(Status::from(status)));
    }
    let mut heap_buf = Vec::<u8>::with_capacity(full_len + 1);
    let mut copied: usize = 0;
    let status = unsafe {
        sys::napi_get_value_string_utf8(
            raw_env,
            raw_val,
            heap_buf.as_mut_ptr().cast(),
            full_len + 1,
            &mut copied,
        )
    };
    if status != sys::Status::napi_ok {
        return Err(Error::from_status(Status::from(status)));
    }
    // Safety: `napi_get_value_string_utf8` initialized `copied` valid UTF-8 bytes within capacity.
    unsafe { heap_buf.set_len(copied) };
    let s = unsafe { std::str::from_utf8_unchecked(&heap_buf) };
    Ok(f(s))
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

#[napi]
pub struct NativeTypingContext {
    inner: lipilekhika::typing::TypingContext,
    /// The diffs applied since the context last returned `context_length` 0 for a key or was cleared (a
    /// time based clear inside the context keeps the older text in front). The context's own
    /// output is always a suffix of it, so its last `to_delete_chars_count` chars are the ones
    /// being deleted, which gives their length in UTF-16 code units.
    output: String,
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

/// Removes the last `count` chars of `text`, returning their length in UTF-16 code units.
fn truncate_last_chars_utf16(text: &mut String, count: usize) -> usize {
    let mut utf16_len = 0;
    for _ in 0..count {
        match text.pop() {
            Some(ch) => utf16_len += ch.len_utf16(),
            None => break,
        }
    }
    utf16_len
}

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
    with_js_str(*env, text, |s| {
        let out = lipilekhika::transliterate(s, from_script, to_script, None);
        env.create_string(out.as_ref())
    })?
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
    with_js_str(*env, text, |s| {
        let out = lipilekhika::transliterate(s, from_script, to_script, trans_options.as_ref());
        env.create_string(out.as_ref())
    })?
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
        let js_out = with_js_str(*env, item, |s| {
            let out = lipilekhika::transliterate(s, from_script, to_script, trans_options.as_ref());
            env.create_string(out.as_ref())
        })??;
        out_arr.set(i, js_out)?;
    }
    Ok(out_arr)
}

#[napi]
impl NativeTypingContext {
    #[napi(constructor)]
    pub fn new(typing_lang: String, options: Option<TypingContextOptionsInput>) -> Result<Self> {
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

        let inner = lipilekhika::typing::TypingContext::new(typing_script, typing_options);

        Ok(Self {
            inner,
            output: String::new(),
        })
    }

    #[napi(js_name = "clear_context")]
    pub fn clear_context(&mut self) {
        self.inner.clear_context();
        self.output.clear();
    }

    #[napi(js_name = "take_key_input")]
    pub fn take_key_input(&mut self, key: String) -> Result<TypingDiffOutput> {
        let diff = self.inner.take_key_input(&key);
        // the Rust count is in code points, JS slices strings in UTF-16 code units
        let to_delete_utf16_count =
            truncate_last_chars_utf16(&mut self.output, diff.to_delete_chars_count);
        if key.is_empty() {
            // an empty key changes nothing in the context
        } else if diff.context_length > 0 {
            self.output.push_str(&diff.diff_add_text);
        } else {
            // the context was cleared
            self.output.clear();
        }
        Ok(TypingDiffOutput {
            to_delete_chars_count: u32::try_from(to_delete_utf16_count)
                .map_err(|_| Error::from_reason("to_delete_chars_count exceeds u32 range"))?,
            diff_add_text: diff.diff_add_text,
            context_length: u32::try_from(diff.context_length)
                .map_err(|_| Error::from_reason("context_length exceeds u32 range"))?,
        })
    }

    #[napi(js_name = "take_key_codepoint")]
    pub fn take_key_codepoint<'e>(
        &mut self,
        env: &'e Env,
        cp: u32,
        mut counts: Uint32ArraySlice<'_>,
    ) -> Result<Option<JsString<'e>>> {
        if counts.len() < 2 {
            return Err(Error::from_reason("counts buffer must have length >= 2"));
        }
        let diff = if cp == EMPTY_KEY_SENTINEL {
            self.inner.take_key_input("")
        } else {
            let ch = char::from_u32(cp).unwrap_or('\u{FFFD}');
            self.inner.take_key_input_char(ch)
        };
        let to_delete_utf16_count =
            truncate_last_chars_utf16(&mut self.output, diff.to_delete_chars_count);
        if cp == EMPTY_KEY_SENTINEL {
            // an empty key changes nothing in the context
        } else if diff.context_length > 0 {
            self.output.push_str(&diff.diff_add_text);
        } else {
            // the context was cleared
            self.output.clear();
        }
        let del = u32::try_from(to_delete_utf16_count)
            .map_err(|_| Error::from_reason("to_delete_chars_count exceeds u32 range"))?;
        let ctx_len = u32::try_from(diff.context_length)
            .map_err(|_| Error::from_reason("context_length exceeds u32 range"))?;
        // Safety: JS execution is single-threaded and no other Rust reference aliases `counts`.
        let out_counts = unsafe { counts.as_mut() };
        out_counts[0] = del;
        out_counts[1] = ctx_len;
        if diff.diff_add_text.is_empty() {
            Ok(None)
        } else {
            Ok(Some(env.create_string(&diff.diff_add_text)?))
        }
    }

    #[napi(js_name = "update_use_native_numerals")]
    pub fn update_use_native_numerals(&mut self, use_native_numerals: bool) {
        self.inner.update_use_native_numerals(use_native_numerals);
    }

    #[napi(js_name = "update_include_inherent_vowel")]
    pub fn update_include_inherent_vowel(&mut self, include_inherent_vowel: bool) {
        self.inner
            .update_include_inherent_vowel(include_inherent_vowel);
    }

    #[napi(js_name = "get_use_native_numerals")]
    pub fn get_use_native_numerals(&self) -> bool {
        self.inner.get_use_native_numerals()
    }

    #[napi(js_name = "get_include_inherent_vowel")]
    pub fn get_include_inherent_vowel(&self) -> bool {
        self.inner.get_include_inherent_vowel()
    }

    #[napi(js_name = "get_normalized_script")]
    pub fn get_normalized_script(&self) -> String {
        self.inner.get_normalized_script().to_string()
    }
}
