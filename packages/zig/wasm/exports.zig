//! The WebAssembly build of the package (`zig build wasm`): a minimal C ABI over `lipilekhika`, with
//! no generated JS glue. The texts go through two buffers in the linear memory, in UTF-16 like the
//! strings of JS: nothing is converted. See `lipi.mjs` for the other side.
//!
//! 1. `lipi_input(size)` once, to get a buffer for texts of up to `size` units (it can be asked for a
//!    larger one later)
//! 2. write the text there, then `lipi_transliterate(length, from_id, to_id, options)`
//! 3. the result is at the address which is at `lipi_output_address()`, until the next call

const std = @import("std");
const lipi = @import("lipilekhika");

const gpa = std.heap.wasm_allocator;

var transliterator: lipi.TransliteratorUtf16 = .init(gpa);
var input: []u16 = &.{};
var output: [*]const u16 = undefined;

/// The address of the pointer to the output of the last call. It is always the same.
export fn lipi_output_address() *const [*]const u16 {
    return &output;
}

/// Makes the input buffer `size` units long. Returns its address, `null` if there is no memory (there
/// is no buffer then).
export fn lipi_input(size: usize) ?[*]u16 {
    // (the old one is freed first, nothing is kept of it)
    gpa.free(input);
    input = &.{};
    input = gpa.alloc(u16, size) catch return null;
    return input.ptr;
}

/// Transliterates the first `length` units of the input buffer.
///
/// - `from_id`, `to_id`: script ids of `script_list.json`
/// - `options`: bit `i` is the custom option `i` of `custom_options.json`
///
/// Returns the length of the output, or a negative number: -1 out of memory, -2 unknown script id or
/// `length`
export fn lipi_transliterate(length: usize, from_id: u32, to_id: u32, options: u32) i32 {
    const from = scriptOf(from_id) orelse return -2;
    const to = scriptOf(to_id) orelse return -2;
    if (length > input.len) return -2;
    var enabled: lipi.CustomOptions = .{};
    if (options != 0) for (0..lipi.CustomOptions.keys.len) |i| {
        enabled.set(@fromBackingInt(@intCast(i)), options >> @intCast(i) & 1 != 0);
    };
    const text = transliterator.transliterate(input[0..length], from, to, if (options != 0) enabled else null) catch return -1;
    output = text.ptr;
    return @intCast(text.len);
}

fn scriptOf(id: u32) ?lipi.Script {
    return lipi.Script.fromId(std.math.cast(u8, id) orelse return null);
}
