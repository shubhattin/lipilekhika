use lipilekhika::scripts::Script;
use napi::bindgen_prelude::{Array, Result, Uint32ArraySlice};
use napi::{Env, Error, JsString, JsValue, Status, sys};
use napi_derive::napi;
use std::collections::HashMap;
use std::mem::MaybeUninit;
use std::str::FromStr;

const STACK_UTF16_LEN: usize = 512;
const STACK_UTF8_LEN: usize = STACK_UTF16_LEN * 3;
const EMPTY_KEY_SENTINEL: u32 = u32::MAX;

/// Encodes UTF-16 `units` into `out` (`out.len() >= units.len() * 3`), replacing lone surrogates
/// with U+FFFD. Returns the number of valid UTF-8 bytes written.
#[inline]
fn utf16_to_utf8_uninit(units: &[u16], out: &mut [MaybeUninit<u8>]) -> usize {
    assert!(out.len() >= units.len() * 3);
    let mut o = 0usize;
    let mut i = 0usize;
    let len = units.len();
    let dst = out.as_mut_ptr().cast::<u8>();
    // SAFETY: `o` advances by at most 3 bytes per UTF-16 unit (4 bytes per 2-unit surrogate pair),
    // so `dst.add(o)` always stays within `out.len() >= len * 3`.
    unsafe {
        while i < len {
            let u = *units.get_unchecked(i);
            if u < 0x80 {
                *dst.add(o) = u as u8;
                o += 1;
                i += 1;
            } else if u < 0x800 {
                *dst.add(o) = (0xC0 | (u >> 6)) as u8;
                *dst.add(o + 1) = (0x80 | (u & 0x3F)) as u8;
                o += 2;
                i += 1;
            } else if (u & 0xF800) != 0xD800 {
                *dst.add(o) = (0xE0 | (u >> 12)) as u8;
                *dst.add(o + 1) = (0x80 | ((u >> 6) & 0x3F)) as u8;
                *dst.add(o + 2) = (0x80 | (u & 0x3F)) as u8;
                o += 3;
                i += 1;
            } else if u <= 0xDBFF && i + 1 < len && (*units.get_unchecked(i + 1) & 0xFC00) == 0xDC00
            {
                let cp = 0x10000
                    + ((((u as u32) - 0xD800) << 10)
                        | ((*units.get_unchecked(i + 1) as u32) - 0xDC00));
                *dst.add(o) = (0xF0 | (cp >> 18)) as u8;
                *dst.add(o + 1) = (0x80 | ((cp >> 12) & 0x3F)) as u8;
                *dst.add(o + 2) = (0x80 | ((cp >> 6) & 0x3F)) as u8;
                *dst.add(o + 3) = (0x80 | (cp & 0x3F)) as u8;
                o += 4;
                i += 2;
            } else {
                *dst.add(o) = 0xEF;
                *dst.add(o + 1) = 0xBF;
                *dst.add(o + 2) = 0xBD;
                o += 3;
                i += 1;
            }
        }
    }
    o
}

/// Reads a JS string via `napi_get_value_string_utf16` into stack buffers and decodes UTF-16 ->
/// UTF-8 in Rust, avoiding V8's slower scalar `napi_get_value_string_utf8` path.
fn with_js_str<R>(env: Env, val: JsString<'_>, f: impl FnOnce(&str) -> R) -> Result<R> {
    let raw_env = env.raw();
    let raw_val = val.raw();
    let mut u16_stack = [MaybeUninit::<u16>::uninit(); STACK_UTF16_LEN];
    let mut written: usize = 0;
    let status = unsafe {
        sys::napi_get_value_string_utf16(
            raw_env,
            raw_val,
            u16_stack.as_mut_ptr().cast(),
            STACK_UTF16_LEN,
            &mut written,
        )
    };
    if status != sys::Status::napi_ok {
        return Err(Error::new(
            Status::from(status),
            if status == sys::Status::napi_string_expected {
                "text must be a string"
            } else {
                "failed to read JS string"
            },
        ));
    }
    // `napi_get_value_string_utf16` copies at most `bufsize - 1` UTF-16 code units plus a NUL
    // terminator, so `written < STACK_UTF16_LEN - 1` guarantees the whole string fit untruncated.
    if written < STACK_UTF16_LEN - 1 {
        // SAFETY: `napi_get_value_string_utf16` initialized `written` UTF-16 code units.
        let units =
            unsafe { std::slice::from_raw_parts(u16_stack.as_ptr().cast::<u16>(), written) };
        let mut u8_stack = [MaybeUninit::<u8>::uninit(); STACK_UTF8_LEN];
        let u8_len = utf16_to_utf8_uninit(units, &mut u8_stack);
        // SAFETY: `utf16_to_utf8_uninit` initialized `u8_len` valid UTF-8 bytes.
        let bytes = unsafe { std::slice::from_raw_parts(u8_stack.as_ptr().cast::<u8>(), u8_len) };
        let s = unsafe { std::str::from_utf8_unchecked(bytes) };
        return Ok(f(s));
    }

    let mut full_len: usize = 0;
    let status = unsafe {
        sys::napi_get_value_string_utf16(raw_env, raw_val, std::ptr::null_mut(), 0, &mut full_len)
    };
    if status != sys::Status::napi_ok {
        return Err(Error::new(
            Status::from(status),
            "failed to query JS string length",
        ));
    }
    let mut u16_heap = Vec::<u16>::with_capacity(full_len + 1);
    let mut copied: usize = 0;
    let status = unsafe {
        sys::napi_get_value_string_utf16(
            raw_env,
            raw_val,
            u16_heap.as_mut_ptr(),
            full_len + 1,
            &mut copied,
        )
    };
    if status != sys::Status::napi_ok {
        return Err(Error::new(
            Status::from(status),
            "failed to read JS string into heap buffer",
        ));
    }
    // SAFETY: `napi_get_value_string_utf16` initialized `copied` UTF-16 units within capacity.
    unsafe { u16_heap.set_len(copied) };
    let mut u8_heap = Vec::<u8>::with_capacity(copied * 3);
    let u8_len = utf16_to_utf8_uninit(&u16_heap, u8_heap.spare_capacity_mut());
    // SAFETY: `utf16_to_utf8_uninit` initialized `u8_len` valid UTF-8 bytes within capacity.
    unsafe { u8_heap.set_len(u8_len) };
    let s = unsafe { std::str::from_utf8_unchecked(&u8_heap) };
    Ok(f(s))
}

/// Creates a JS string using `napi_create_string_latin1` for ASCII and `napi_create_string_utf16`
/// (stack-buffered) for non-ASCII, avoiding V8's slower UTF-8 decoding path.
#[inline]
fn create_js_string_fast<'e>(env: &'e Env, s: &str) -> Result<JsString<'e>> {
    use napi::bindgen_prelude::FromNapiValue;
    let raw_env = env.raw();
    let mut raw_out = std::ptr::null_mut();
    if s.is_ascii() {
        let status = unsafe {
            sys::napi_create_string_latin1(
                raw_env,
                s.as_ptr().cast(),
                s.len() as isize,
                &mut raw_out,
            )
        };
        if status != sys::Status::napi_ok {
            return Err(Error::from_status(Status::from(status)));
        }
        return unsafe { JsString::from_napi_value(raw_env, raw_out) };
    }
    let mut stack = [MaybeUninit::<u16>::uninit(); STACK_UTF16_LEN];
    let mut len = 0usize;
    let mut iter = s.encode_utf16();
    for unit in iter.by_ref() {
        if len == STACK_UTF16_LEN {
            let mut heap = Vec::with_capacity(STACK_UTF16_LEN + s.len() / 2);
            heap.extend_from_slice(unsafe {
                std::slice::from_raw_parts(stack.as_ptr().cast::<u16>(), STACK_UTF16_LEN)
            });
            heap.push(unit);
            heap.extend(iter);
            let status = unsafe {
                sys::napi_create_string_utf16(
                    raw_env,
                    heap.as_ptr(),
                    heap.len() as isize,
                    &mut raw_out,
                )
            };
            if status != sys::Status::napi_ok {
                return Err(Error::from_status(Status::from(status)));
            }
            return unsafe { JsString::from_napi_value(raw_env, raw_out) };
        }
        stack[len].write(unit);
        len += 1;
    }
    let status = unsafe {
        sys::napi_create_string_utf16(
            raw_env,
            stack.as_ptr().cast::<u16>(),
            len as isize,
            &mut raw_out,
        )
    };
    if status != sys::Status::napi_ok {
        return Err(Error::from_status(Status::from(status)));
    }
    unsafe { JsString::from_napi_value(raw_env, raw_out) }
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
    with_js_str(*env, text, |s| {
        let out = lipilekhika::transliterate(s, from_script, to_script, None);
        create_js_string_fast(env, out.as_ref())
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
        create_js_string_fast(env, out.as_ref())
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
            create_js_string_fast(env, out.as_ref())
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

    // Kept for direct `.node` callers; `node.ts` uses `take_key_codepoint`.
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
            Ok(Some(create_js_string_fast(env, &diff.diff_add_text)?))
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
