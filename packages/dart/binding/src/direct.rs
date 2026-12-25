//! C functions for the calls which have to be fast: a plain transliteration and the keys of a
//! typing context (`lib/src/direct.dart` calls them with `dart:ffi`). flutter_rust_bridge, which
//! has the rest of the API, writes the arguments and the result of a call to a message, in UTF-8:
//! that takes about 10 times as long as a transliteration.
//!
//! The texts are UTF-16, like the strings of Dart. Nothing here unwinds: the only panics are bugs,
//! which abort in an `extern "C"` function.

use lipilekhika::scripts::Script;
use lipilekhika::typing::{TypingContext, TypingContextOptions};
use std::str::FromStr;

/// Buffers for the texts, one of these for each isolate (it is used by one thread at a time).
///
/// Dart reads the first three fields.
#[repr(C)]
pub struct Buffers {
    input: *mut u16,
    output: *const u16,
    output_len: usize,
    input_buffer: Vec<u16>,
    output_buffer: Vec<u16>,
}

impl Buffers {
    fn set_output(&mut self, output: Vec<u16>) {
        self.output_buffer = output;
        self.output = self.output_buffer.as_ptr();
        self.output_len = self.output_buffer.len();
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn lipilekhika_buffers_new() -> *mut Buffers {
    Box::into_raw(Box::new(Buffers {
        input: std::ptr::null_mut(),
        output: std::ptr::null(),
        output_len: 0,
        input_buffer: Vec::new(),
        output_buffer: Vec::new(),
    }))
}

/// # Safety
/// `buffers` is one of `lipilekhika_buffers_new`, not used after this.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lipilekhika_buffers_free(buffers: *mut Buffers) {
    // SAFETY: the caller's contract.
    drop(unsafe { Box::from_raw(buffers) });
}

/// Makes `input` a buffer of `len` units
///
/// # Safety
/// `buffers` is one of `lipilekhika_buffers_new`, used by no one else during the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lipilekhika_buffers_reserve(buffers: *mut Buffers, len: usize) {
    // SAFETY: the caller's contract.
    let buffers = unsafe { &mut *buffers };
    buffers.input_buffer = vec![0; len];
    buffers.input = buffers.input_buffer.as_mut_ptr();
}

/// The id of the script or language name in the first `len` units of `input`, `-1` if it is not one
///
/// # Safety
/// As for [`lipilekhika_buffers_reserve`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lipilekhika_script_id(buffers: *const Buffers, len: usize) -> i32 {
    // SAFETY: the caller's contract.
    let buffers = unsafe { &*buffers };
    let name = String::from_utf16_lossy(&buffers.input_buffer[..len]);
    // (trimmed as in `api::parse_script`)
    let script = Script::from_str(name.trim()).ok();
    let id = script.and_then(|script| {
        (1..=u8::MAX).find(|&id| Script::from_id(id).is_some_and(|of_id| is_same(of_id, script)))
    });
    id.map_or(-1, i32::from)
}

fn is_same(a: Script, b: Script) -> bool {
    lipilekhika::ScriptListEnum::from(a) == lipilekhika::ScriptListEnum::from(b)
}

/// Transliterates the first `len` units of `input` between two scripts of `lipilekhika_script_id`,
/// into `output` (valid until the next call)
///
/// # Safety
/// As for [`lipilekhika_buffers_reserve`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lipilekhika_transliterate(
    buffers: *mut Buffers,
    len: usize,
    from_id: u8,
    to_id: u8,
) {
    // SAFETY: the caller's contract.
    let buffers = unsafe { &mut *buffers };
    let (Some(from), Some(to)) = (Script::from_id(from_id), Script::from_id(to_id)) else {
        panic!("not a script id");
    };
    // (the last output is freed first)
    buffers.set_output(Vec::new());
    let input = &buffers.input_buffer[..len];
    let output = lipilekhika::transliterate_utf16(input, from, to, None).into_owned();
    buffers.set_output(output);
}

/// A new typing context for a script of `lipilekhika_script_id`
#[unsafe(no_mangle)]
pub extern "C" fn lipilekhika_typing_new(
    script_id: u8,
    auto_context_clear_time_ms: u64,
    use_native_numerals: bool,
    include_inherent_vowel: bool,
) -> *mut TypingContext {
    let Some(script) = Script::from_id(script_id) else {
        panic!("not a script id");
    };
    let options = TypingContextOptions {
        auto_context_clear_time_ms,
        use_native_numerals,
        include_inherent_vowel,
    };
    Box::into_raw(Box::new(TypingContext::new(script, Some(options))))
}

/// # Safety
/// `context` is one of `lipilekhika_typing_new`, not used after this.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lipilekhika_typing_free(context: *mut TypingContext) {
    // SAFETY: the caller's contract.
    drop(unsafe { Box::from_raw(context) });
}

/// Gives a key (its code point, `-1` for an empty one) to a typing context. Returns the diff in one
/// number, from the low bits:
/// - 32 bits: the first two UTF-16 units of the added text
/// - 8 bits: its length, `3` if it is longer (`lipilekhika_typing_diff_text` gives it then)
/// - 8 bits: the context length
/// - 16 bits: the characters to delete
///
/// # Safety
/// `context` is one of `lipilekhika_typing_new`, used by no one else during the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lipilekhika_typing_take_key(context: *mut TypingContext, key: i32) -> i64 {
    // SAFETY: the caller's contract.
    let context = unsafe { &mut *context };
    let (deleted, text, context_length) = if key < 0 {
        (0, "", context.take_key_input("").context_length)
    } else {
        let key = char::from_u32(key as u32).unwrap_or(char::REPLACEMENT_CHARACTER);
        context.take_key_input_char_borrowed(key)
    };
    let mut units = text.encode_utf16();
    let (first, second) = (units.next(), units.next());
    let len = [first, second, units.next()].iter().flatten().count();
    // (a key only changes the end of the context, which is a few characters)
    let numbers = (deleted as u64) << 16 | (context_length as u64) << 8 | len as u64;
    let text = u64::from(second.unwrap_or(0)) << 16 | u64::from(first.unwrap_or(0));
    (numbers << 32 | text) as i64
}

/// Writes the added text of the last key of `context` to the output of `buffers`
///
/// # Safety
/// As for [`lipilekhika_typing_take_key`] and [`lipilekhika_buffers_reserve`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lipilekhika_typing_diff_text(
    context: *const TypingContext,
    buffers: *mut Buffers,
) {
    // SAFETY: the caller's contract.
    let (context, buffers) = unsafe { (&*context, &mut *buffers) };
    buffers.set_output(context.last_diff_text().encode_utf16().collect());
}

/// # Safety
/// As for [`lipilekhika_typing_take_key`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lipilekhika_typing_clear(context: *mut TypingContext) {
    // SAFETY: the caller's contract.
    unsafe { &mut *context }.clear_context();
}

/// # Safety
/// As for [`lipilekhika_typing_take_key`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lipilekhika_typing_set_options(
    context: *mut TypingContext,
    use_native_numerals: bool,
    include_inherent_vowel: bool,
) {
    // SAFETY: the caller's contract.
    let context = unsafe { &mut *context };
    context.update_use_native_numerals(use_native_numerals);
    context.update_include_inherent_vowel(include_inherent_vowel);
}
