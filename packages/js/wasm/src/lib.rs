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

/// Transliterates `SCRATCH_IN[..in_len]` without options into `SCRATCH_OUT`, storing the output
/// pointer in `SCRATCH_OUT_PTR` and returning the output UTF-8 byte length (or `u32::MAX` on error).
#[wasm_bindgen]
pub fn wasm_transliterate_buf(in_len: usize, from_id: u8, to_id: u8) -> u32 {
    let Some(from) = Script::from_id(from_id) else {
        return u32::MAX;
    };
    let Some(to) = Script::from_id(to_id) else {
        return u32::MAX;
    };
    SCRATCH_IN.with(|in_cell| {
        let in_buf = in_cell.borrow();
        let Some(bytes) = in_buf.get(..in_len) else {
            return u32::MAX;
        };
        // Safety: callers (`core.ts`) encode into `SCRATCH_IN` using `TextEncoder.encodeInto`,
        // which always produces valid UTF-8 (same trust model as `wasm-bindgen` `&str` decoding).
        let text = unsafe { std::str::from_utf8_unchecked(bytes) };
        let out = lipilekhika::transliterate(text, from, to, None);
        SCRATCH_OUT.with(|out_cell| {
            let mut out_buf = out_cell.borrow_mut();
            *out_buf = out.into_owned();
            SCRATCH_OUT_PTR.store(out_buf.as_ptr() as u32, Ordering::Relaxed);
            u32::try_from(out_buf.len()).unwrap_or(u32::MAX)
        })
    })
}

fn parse_trans_options(
    trans_options: Option<js_sys::Object>,
) -> Result<Option<CustomOptions>, JsError> {
    let Some(obj) = trans_options else {
        return Ok(None);
    };

    let entries = js_sys::Object::entries(&obj);
    let mut options = CustomOptions::default();
    let mut saw_any = false;

    for i in 0..entries.length() {
        let entry = js_sys::Array::from(&entries.get(i));
        let key = entry
            .get(0)
            .as_string()
            .ok_or_else(|| JsError::new("trans_options keys must be strings"))?;
        let value = entry.get(1);
        // an `undefined` value is taken as not set (like a missing key)
        if value.is_undefined() {
            continue;
        }
        let value = value
            .as_bool()
            .ok_or_else(|| JsError::new("trans_options value must be a boolean"))?;
        options
            .try_set(&key, value)
            .map_err(|_| JsError::new(&format!("unknown trans_options key: {key}")))?;
        saw_any = true;
    }

    if !saw_any {
        Ok(None)
    } else {
        Ok(Some(options))
    }
}

fn transliterate_by_id(
    text: &str,
    from_id: u8,
    to_id: u8,
    trans_options: Option<&CustomOptions>,
) -> Result<String, JsError> {
    let from = Script::from_id(from_id).ok_or_else(|| JsError::new("invalid source script id"))?;
    let to = Script::from_id(to_id).ok_or_else(|| JsError::new("invalid target script id"))?;

    Ok(lipilekhika::transliterate(text, from, to, trans_options).into_owned())
}

fn piece_at<'a>(joined: &'a str, offsets: &[u32], index: usize) -> Result<&'a str, JsError> {
    let start = offsets[index * 2] as usize;
    let end = offsets[index * 2 + 1] as usize;
    if !joined.is_char_boundary(start) {
        return Err(JsError::new(
            "text offset start is not a UTF-8 char boundary",
        ));
    }
    if !joined.is_char_boundary(end) {
        return Err(JsError::new("text offset end is not a UTF-8 char boundary"));
    }
    joined
        .get(start..end)
        .ok_or_else(|| JsError::new("invalid text offsets"))
}

/// Borrow slices from `joined` using `[start, end)` pairs in `offsets`.
fn slices_from_joined<'a>(joined: &'a str, offsets: &[u32]) -> Result<Vec<&'a str>, JsError> {
    if offsets.len() % 2 != 0 {
        return Err(JsError::new("offsets length must be a multiple of 2"));
    }

    let count = offsets.len() / 2;
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        out.push(piece_at(joined, offsets, i)?);
    }
    Ok(out)
}

fn transliterate_many_by_id(
    joined: &str,
    offsets: &[u32],
    from_id: u8,
    to_id: u8,
    trans_options: Option<&CustomOptions>,
) -> Result<Vec<String>, JsError> {
    if from_id == to_id {
        return Ok(slices_from_joined(joined, offsets)?
            .into_iter()
            .map(str::to_owned)
            .collect());
    }

    if offsets.len() % 2 != 0 {
        return Err(JsError::new("offsets length must be a multiple of 2"));
    }

    let from = Script::from_id(from_id).ok_or_else(|| JsError::new("invalid source script id"))?;
    let to = Script::from_id(to_id).ok_or_else(|| JsError::new("invalid target script id"))?;

    let count = offsets.len() / 2;
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let piece = piece_at(joined, offsets, i)?;
        out.push(lipilekhika::transliterate(piece, from, to, trans_options).into_owned());
    }

    Ok(out)
}

/// Fast path: transliterate without custom options (no JS object parsing).
#[wasm_bindgen]
pub fn transliterate_no_options(text: &str, from_id: u8, to_id: u8) -> Result<String, JsError> {
    transliterate_by_id(text, from_id, to_id, None)
}

/// Transliterate with custom options from a JS object.
#[wasm_bindgen]
pub fn transliterate_with_options(
    text: &str,
    from_id: u8,
    to_id: u8,
    trans_options: js_sys::Object,
) -> Result<String, JsError> {
    let options = parse_trans_options(Some(trans_options))?;
    transliterate_by_id(text, from_id, to_id, options.as_ref())
}

/// Bulk transliterate without custom options. `offsets` is `[start0, end0, start1, end1, ...]`.
#[wasm_bindgen]
pub fn transliterate_many_no_options(
    joined_text: &str,
    offsets: &[u32],
    from_id: u8,
    to_id: u8,
) -> Result<Vec<String>, JsError> {
    transliterate_many_by_id(joined_text, offsets, from_id, to_id, None)
}

/// Bulk transliterate with custom options from a JS object.
#[wasm_bindgen]
pub fn transliterate_many_with_options(
    joined_text: &str,
    offsets: &[u32],
    from_id: u8,
    to_id: u8,
    trans_options: js_sys::Object,
) -> Result<Vec<String>, JsError> {
    let options = parse_trans_options(Some(trans_options))?;
    transliterate_many_by_id(joined_text, offsets, from_id, to_id, options.as_ref())
}
