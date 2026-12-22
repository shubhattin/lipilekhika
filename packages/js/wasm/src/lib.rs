//! The WASM binding, made to be small: `no_std` (the panic hook of `std` and the formatting of its
//! messages stay out of the binary), an allocator of its own, and one entry which takes numbers
//! only. The texts go through two buffers in the linear memory that `core.ts` reads and writes, so
//! none of the string conversions of wasm-bindgen are needed.

#![cfg_attr(target_arch = "wasm32", no_std)]

extern crate alloc;

#[cfg(target_arch = "wasm32")]
mod allocator;

use alloc::string::String;
use alloc::vec::Vec;
use core::cell::UnsafeCell;
use lipilekhika::CustomOptions;
use lipilekhika::scripts::Script;
use wasm_bindgen::prelude::*;

/// A panic is a bug (the arguments are checked by `core.ts`): it traps, a `RuntimeError` in JS
#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

struct Buffers {
    input: Vec<u8>,
    output: String,
    /// Address of the output, read by `core.ts` from the memory (see [`output_address`])
    output_ptr: *const u8,
}

struct Global(UnsafeCell<Buffers>);

// SAFETY: the module has no threads (it is built without `atomics`), and the functions below do
// not call each other or back into JS.
unsafe impl Sync for Global {}

static BUFFERS: Global = Global(UnsafeCell::new(Buffers {
    input: Vec::new(),
    output: String::new(),
    output_ptr: core::ptr::null(),
}));

fn buffers() -> &'static mut Buffers {
    // SAFETY: only one of the functions below runs at a time, each takes the reference once and
    // does not keep it (see `Global`).
    unsafe { &mut *BUFFERS.0.get() }
}

/// The address of the pointer to the output of the last call. It is always the same.
#[wasm_bindgen]
pub fn output_address() -> *const *const u8 {
    &raw const buffers().output_ptr
}

/// Makes the input buffer `size` bytes long and returns its address
#[wasm_bindgen]
pub fn input_buffer(size: usize) -> *mut u8 {
    let input = &mut buffers().input;
    // (the old one is freed first)
    *input = Vec::new();
    input.resize(size, 0);
    input.as_mut_ptr()
}

/// Transliterates the first `length` bytes of the input buffer. Returns the length of the output
/// (UTF-8), its address is at [`output_address`] until the next call.
///
/// Called by `core.ts` with the ids of two scripts and `length` bytes of UTF-8 that
/// `TextEncoder.encodeInto` wrote.
#[wasm_bindgen]
pub fn transliterate(length: usize, from_id: u8, to_id: u8, options_mask: u32) -> usize {
    let buffers = buffers();
    let (Some(from), Some(to), Some(text)) = (
        Script::from_id(from_id),
        Script::from_id(to_id),
        buffers.input.get(..length),
    ) else {
        panic!();
    };
    // SAFETY: `TextEncoder` wrote it, which gives only valid UTF-8.
    let text = unsafe { core::str::from_utf8_unchecked(text) };
    let options = (options_mask != 0).then(|| CustomOptions::from_bitmask(options_mask));
    // (the last output is freed first)
    buffers.output = String::new();
    buffers.output = lipilekhika::transliterate(text, from, to, options.as_ref()).into_owned();
    buffers.output_ptr = buffers.output.as_ptr();
    buffers.output.len()
}
