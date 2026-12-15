use lipilekhika::CustomOptions;
use lipilekhika::scripts::Script;
use std::cell::RefCell;
use std::sync::atomic::{AtomicU32, Ordering};
use wasm_bindgen::prelude::*;

thread_local! {
    static SCRATCH_IN: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static SCRATCH_OUT: RefCell<String> = const { RefCell::new(String::new()) };
}

static SCRATCH_OUT_PTR: AtomicU32 = AtomicU32::new(0);

#[inline]
fn options_from_mask(mask: u32) -> Option<CustomOptions> {
    (mask != 0).then(|| CustomOptions::from_bitmask(mask))
}

/// Returns the fixed address in linear memory holding the pointer to the latest scratch output.
#[wasm_bindgen]
pub fn wasm_out_ptr_addr() -> *const u32 {
    SCRATCH_OUT_PTR.as_ptr().cast()
}

/// Ensures the reusable scratch input buffer has at least `min_cap` bytes and returns its pointer.
#[wasm_bindgen]
pub fn wasm_in_buf(min_cap: usize) -> *mut u8 {
    SCRATCH_IN.with(|cell| {
        let mut buf = cell.borrow_mut();
        if buf.len() < min_cap {
            buf.resize(min_cap, 0);
        }
        buf.as_mut_ptr()
    })
}

/// Transliterates `SCRATCH_IN[..in_len]` into `SCRATCH_OUT`, storing the output pointer in
/// `SCRATCH_OUT_PTR` and returning the output UTF-8 byte length (or `u32::MAX` on error).
#[wasm_bindgen]
pub fn wasm_transliterate_buf(in_len: usize, from_id: u8, to_id: u8, options_mask: u32) -> u32 {
    let Some(from) = Script::from_id(from_id) else {
        return u32::MAX;
    };
    let Some(to) = Script::from_id(to_id) else {
        return u32::MAX;
    };
    let options = options_from_mask(options_mask);
    SCRATCH_IN.with(|in_cell| {
        let in_buf = in_cell.borrow();
        let Some(bytes) = in_buf.get(..in_len) else {
            return u32::MAX;
        };
        let Ok(text) = std::str::from_utf8(bytes) else {
            return u32::MAX;
        };
        let out = lipilekhika::transliterate(text, from, to, options.as_ref());
        SCRATCH_OUT.with(|out_cell| {
            let mut out_buf = out_cell.borrow_mut();
            *out_buf = out.into_owned();
            SCRATCH_OUT_PTR.store(out_buf.as_ptr() as u32, Ordering::Relaxed);
            u32::try_from(out_buf.len()).unwrap_or(u32::MAX)
        })
    })
}

/// Transliterate a single string directly (used when input exceeds the scratch buffer).
///
/// Caller contract (`core.ts`): `from_id` and `to_id` are pre-validated script IDs; invalid IDs
/// return an empty string to avoid pulling `JsError` formatting into the WASM binary.
#[wasm_bindgen]
pub fn transliterate_str(text: &str, from_id: u8, to_id: u8, options_mask: u32) -> String {
    let Some(from) = Script::from_id(from_id) else {
        debug_assert!(false, "invalid from_id: {from_id}");
        return String::new();
    };
    let Some(to) = Script::from_id(to_id) else {
        debug_assert!(false, "invalid to_id: {to_id}");
        return String::new();
    };
    let options = options_from_mask(options_mask);
    lipilekhika::transliterate(text, from, to, options.as_ref()).into_owned()
}

/// Bulk transliterate. `offsets` is `[start0, end0, start1, end1, ...]`.
///
/// Caller contract (`core.ts`): `from_id`/`to_id` are valid script IDs and every `(start, end)`
/// pair is a valid UTF-8 slice of `joined_text`.
#[wasm_bindgen]
pub fn transliterate_many(
    joined_text: &str,
    offsets: &[u32],
    from_id: u8,
    to_id: u8,
    options_mask: u32,
) -> Vec<String> {
    let count = offsets.len() / 2;
    let mut out = Vec::with_capacity(count);
    let Some(from) = Script::from_id(from_id) else {
        debug_assert!(false, "invalid from_id: {from_id}");
        return out;
    };
    let Some(to) = Script::from_id(to_id) else {
        debug_assert!(false, "invalid to_id: {to_id}");
        return out;
    };
    let options = options_from_mask(options_mask);
    for i in 0..count {
        let start = offsets[i * 2] as usize;
        let end = offsets[i * 2 + 1] as usize;
        let Some(piece) = joined_text.get(start..end) else {
            debug_assert!(false, "invalid piece slice {start}..{end}");
            return Vec::new();
        };
        if from_id == to_id {
            out.push(piece.to_owned());
        } else {
            out.push(lipilekhika::transliterate(piece, from, to, options.as_ref()).into_owned());
        }
    }
    out
}
