//! The WebAssembly build of the package (`zig build wasm`): a C ABI over `lipilekhika`, with no
//! JS glue generated. A JS caller writes the input (UTF-8) into memory from `lipi_alloc`, calls
//! `lipi_transliterate`, and reads the result at `lipi_result_ptr()` (see `wasm/lipi.mjs`).
//!
//! One `Transliterator` is kept between calls (its buffers are reused), and the result is
//! borrowed from it: valid until the next call.

const std = @import("std");
const lipi = @import("lipilekhika");

const gpa = std.heap.wasm_allocator;

var transliterator: lipi.Transliterator = .{ .gpa = gpa };
var result: []const u8 = "";

/// `len` bytes for the caller (the input), or null. Free them with `lipi_free`.
export fn lipi_alloc(len: usize) ?[*]u8 {
    const s = gpa.alloc(u8, len) catch return null;
    return s.ptr;
}

export fn lipi_free(ptr: [*]u8, len: usize) void {
    gpa.free(ptr[0..len]);
}

/// Loads the script data now (else on the first call).
export fn lipi_preload() void {
    lipi.preloadScriptData();
}

/// Transliterates `len` bytes at `ptr` from the script `from_id` to `to_id` (the ids of
/// `script_list.json`). `options`: bit `i` enables the custom option `CustomOptions.keys[i]`,
/// `has_options` 0 for none.
///
/// Returns the byte length of the result (at `lipi_result_ptr()`), or an error: -1 out of
/// memory, -2 invalid UTF-8, -3 unknown script id, -4 input too long.
export fn lipi_transliterate(ptr: [*]const u8, len: usize, from_id: u32, to_id: u32, options: u32, has_options: u32) i32 {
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
    result = transliterator.transliterate(ptr[0..len], from, to, opts) catch |err| return switch (err) {
        error.OutOfMemory => -1,
        error.InvalidUtf8 => -2,
        error.InputTooLong => -4,
    };
    return @intCast(result.len);
}

export fn lipi_result_ptr() [*]const u8 {
    return result.ptr;
}
