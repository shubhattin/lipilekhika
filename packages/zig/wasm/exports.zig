//! The WebAssembly build of the package (`zig build wasm`): a minimal C ABI over `lipilekhika`,
//! with no generated JS glue.
//!
//! Fast path (zero per-call malloc/free, single WASM crossing per transliteration):
//! 1. Call `lipi_in_buf(min_cap)` once to get/grow the reusable input scratch buffer.
//! 2. Encode UTF-8 input into it with `TextEncoder.encodeInto`.
//! 3. Call `lipi_transliterate_buf(len, from_id, to_id, options, has_options)`.
//! 4. Read the output pointer from linear memory at `lipi_result_ptr_addr()` and decode `n` bytes.
//!
//! Classic pointer ABI (`lipi_alloc`, `lipi_free`, `lipi_transliterate`, `lipi_result_ptr`) is
//! also exported for arbitrary C-ABI callers.

const std = @import("std");
const lipi = @import("lipilekhika");

const gpa = std.heap.wasm_allocator;

var transliterator: lipi.Transliterator = .{ .gpa = gpa };
var scratch_in: std.ArrayList(u8) = .empty;
var result_ptr_word: u32 = 0;

/// Returns the fixed linear-memory address holding the `u32` pointer to the latest result.
export fn lipi_result_ptr_addr() *const u32 {
    return &result_ptr_word;
}

/// Ensures the reusable input scratch buffer has at least `min_cap` bytes and returns its pointer,
/// or `null` on out-of-memory.
export fn lipi_in_buf(min_cap: usize) ?[*]u8 {
    if (scratch_in.capacity < min_cap) {
        scratch_in.ensureTotalCapacity(gpa, min_cap) catch return null;
    }
    return scratch_in.items.ptr;
}

/// `len` bytes for the caller (the input), or null. Free them with `lipi_free`.
export fn lipi_alloc(len: usize) ?[*]u8 {
    const s = gpa.alloc(u8, len) catch return null;
    return s.ptr;
}

export fn lipi_free(ptr: [*]u8, len: usize) void {
    gpa.free(ptr[0..len]);
}

/// Validates and initializes the embedded `lipi_data.bin` now (else on the first call).
export fn lipi_preload() void {
    lipi.preloadScriptData();
}

fn runTransliterate(input: []const u8, from_id: u32, to_id: u32, options: u32, has_options: u32) i32 {
    const from = lipi.Script.fromId(std.math.cast(u8, from_id) orelse return -3) orelse return -3;
    const to = lipi.Script.fromId(std.math.cast(u8, to_id) orelse return -3) orelse return -3;
    var opts: ?lipi.CustomOptions = null;
    if (has_options != 0) {
        var o: lipi.CustomOptions = .{};
        for (0..lipi.CustomOptions.keys.len) |i| {
            o.set(@fromBackingInt(@intCast(i)), options & (@as(u32, 1) << @intCast(i)) != 0);
        }
        opts = o;
    }
    const out = transliterator.transliterate(input, from, to, opts) catch |err| return switch (err) {
        error.OutOfMemory => -1,
        error.InvalidUtf8 => -2,
        error.InputTooLong => -4,
    };
    result_ptr_word = @intCast(@intFromPtr(out.ptr));
    return @intCast(out.len);
}

/// Transliterates `len` bytes from the reusable input scratch buffer (`lipi_in_buf`).
/// Stores the output pointer at `lipi_result_ptr_addr()` and returns byte length, or negative error:
/// -1 out of memory, -2 invalid UTF-8, -3 unknown script id, -4 input too long / out of bounds.
export fn lipi_transliterate_buf(len: usize, from_id: u32, to_id: u32, options: u32, has_options: u32) i32 {
    if (len > scratch_in.capacity) return -4;
    return runTransliterate(scratch_in.items.ptr[0..len], from_id, to_id, options, has_options);
}

/// Transliterates `len` bytes at `ptr` from `from_id` to `to_id`.
export fn lipi_transliterate(ptr: [*]const u8, len: usize, from_id: u32, to_id: u32, options: u32, has_options: u32) i32 {
    return runTransliterate(ptr[0..len], from_id, to_id, options, has_options);
}

export fn lipi_result_ptr() u32 {
    return result_ptr_word;
}
