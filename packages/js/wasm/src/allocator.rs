//! The allocator of the module: a free list per power of two, over `memory.grow`.
//!
//! The library allocates the output of a call (freed by the next one), a few short lived lists,
//! and the data of the scripts, which is kept. For that this is as good as the general allocator
//! of `std` (dlmalloc), in a tenth of its code. A freed block is only used again for the same
//! size class, blocks are never merged or given back (a WASM memory can not shrink).

use core::alloc::{GlobalAlloc, Layout};
use core::arch::wasm32::{memory_grow, memory_size};
use core::cell::UnsafeCell;
use core::ptr::null_mut;

const PAGE: usize = 1 << 16;
/// Alignment of every block (the types of the library need at most 8)
const ALIGN: usize = 16;

struct State {
    /// The first free block of each size `1 << i`, null if none. A free block starts with the
    /// address of the next one.
    free: [*mut u8; usize::BITS as usize],
    /// The memory from here to `end` was never used (`0`: before the first allocation)
    next: usize,
    end: usize,
}

struct Allocator(UnsafeCell<State>);

// SAFETY: the module has no threads (it is built without `atomics`).
unsafe impl Sync for Allocator {}

#[global_allocator]
static ALLOCATOR: Allocator = Allocator(UnsafeCell::new(State {
    free: [null_mut(); usize::BITS as usize],
    next: 0,
    end: 0,
}));

unsafe extern "C" {
    /// The end of the static data, set by the linker
    static __heap_base: u8;
}

/// The size class of a block for `size` bytes: `1 << class`. (The size of a `Layout` is at most
/// `isize::MAX`, so the largest one is `1 << 31`.)
fn class_of(size: usize) -> usize {
    size.max(ALIGN).next_power_of_two().trailing_zeros() as usize
}

// SAFETY: a block is `1 << class_of(size) >= size` bytes at a multiple of `ALIGN`, is either in a
// free list or given out, and the ones cut from the unused memory do not overlap.
unsafe impl GlobalAlloc for Allocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        // SAFETY: no other reference to the state exists: no threads, and nothing here allocates.
        let state = unsafe { &mut *self.0.get() };
        if layout.align() > ALIGN {
            return null_mut();
        }
        let class = class_of(layout.size());
        let block = state.free[class];
        if !block.is_null() {
            // SAFETY: a free block starts with the address of the next one.
            state.free[class] = unsafe { *block.cast::<*mut u8>() };
            return block;
        }
        if state.next == 0 {
            state.next = (&raw const __heap_base as usize).next_multiple_of(ALIGN);
            state.end = memory_size(0) * PAGE;
        }
        let block = state.next;
        let Some(next) = block.checked_add(1 << class) else {
            return null_mut();
        };
        if next > state.end {
            let pages = (next - state.end).div_ceil(PAGE);
            if memory_grow(0, pages) == usize::MAX {
                return null_mut();
            }
            state.end += pages * PAGE;
        }
        state.next = next;
        block as *mut u8
    }

    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        // SAFETY: as in `alloc`. The block is of the class of its layout, and is not used any more.
        unsafe {
            let free = &mut (*self.0.get()).free[class_of(layout.size())];
            *block.cast::<*mut u8>() = *free;
            *free = block;
        }
    }

    unsafe fn realloc(&self, block: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if class_of(layout.size()) == class_of(new_size) {
            return block;
        }
        // SAFETY: the contract of `realloc`: `new_size` is not 0 and a valid size for the
        // alignment, `block` is one of `layout`. The new block is another one.
        unsafe {
            let new_block = self.alloc(Layout::from_size_align_unchecked(new_size, layout.align()));
            if !new_block.is_null() {
                let size = layout.size().min(new_size);
                core::ptr::copy_nonoverlapping(block, new_block, size);
                self.dealloc(block, layout);
            }
            new_block
        }
    }
}
