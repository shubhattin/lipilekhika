//! Lipi Lekhika: transliteration between Indian Brahmic scripts and romanizations.
//!
//! ```zig
//! const lipi = @import("lipilekhika");
//!
//! const out = try lipi.transliterate(gpa, "namaste", .normal, .devanagari, null);
//! defer gpa.free(out);
//! ```
//!
//! Scripts are `Script` values; `Script.fromName` resolves a name, a language (`Hindi`) or an
//! alias (`dev`).
//!
//! Input: text must be valid UTF-8, else `error.InvalidUtf8` (nothing is read past the end of
//! broken text). A typing key given as a codepoint must be a valid one (`error.InvalidCodepoint`).
//!
//! Memory: every function that allocates takes the allocator.
//! - `transliterate` and `emulateTyping` return memory the caller owns (free it with the same
//!   allocator).
//! - `Transliterator` and `TypingContext` reuse their buffers between calls and return text
//!   borrowed from them: valid until their next call (copy it to keep it). `deinit` frees them.
//! - The script data is embedded and loaded once, on first use (thread safe).
//!
//! Errors leave things as they were: a `Transliterator` is usable after one, and a
//! `TypingContext` is in the state before the key, so the key can be given again.
//!
//! Time: the typing idle auto-clear takes the time of each key from the caller
//! (`TypingContext.takeKeyInputAt`, `typing.nowMs(io)`), the library itself does no I/O.

const std = @import("std");
const Allocator = std.mem.Allocator;

pub const scripts = @import("scripts.zig");
pub const Script = scripts.Script;
pub const custom_options = @import("custom_options.zig");
pub const CustomOptions = custom_options.CustomOptions;

pub const typing = @import("typing.zig");
pub const TypingContext = typing.TypingContext;
pub const TypingContextOptions = typing.TypingContextOptions;
pub const TypingDiff = typing.TypingDiff;
pub const emulateTyping = typing.emulateTyping;
pub const nowMs = typing.nowMs;

const schema = @import("script_data/schema.zig");
const loader = @import("script_data/loader.zig");
const core = @import("transliterate/core.zig");

pub const Error = Allocator.Error || error{
    /// The input is not valid UTF-8.
    InvalidUtf8,
    /// The input is 4 GiB or longer.
    InputTooLong,
};

fn checkLength(text: []const u8) Error!void {
    if (text.len >= std.math.maxInt(u32)) return error.InputTooLong;
}

/// Transliterates `text` from `from` to `to` with the custom transliteration `options`.
///
/// Returns the text in memory owned by the caller (free it with `gpa.free`). The same script on
/// both sides (Hindi -> Sanskrit) returns a copy of `text`.
pub fn transliterate(gpa: Allocator, text: []const u8, from: Script, to: Script, options: ?CustomOptions) Error![]u8 {
    // The working buffers come from the stack for a short text (`gpa` for a longer one), so the
    // only allocation is the result, of its exact size.
    var stack_buf: [one_shot_stack_bytes]u8 = undefined;
    var buffer_first: std.heap.BufferFirstAllocator = .init(&stack_buf, gpa);
    var t: Transliterator = .init(buffer_first.allocator());
    defer t.deinit();
    const out = try t.transliterate(text, from, to, options);
    return gpa.dupe(u8, out);
}

/// Stack used by `transliterate` for its working buffers: a text of a few hundred characters.
const one_shot_stack_bytes = 4096;

/// Transliterates many texts, reusing its buffers between the calls (no allocation once they
/// are large enough). Not thread safe: use one per thread.
pub const Transliterator = struct {
    gpa: Allocator,
    scratch: core.Scratch = .{},
    out: std.ArrayList(u8) = .empty,

    pub fn init(gpa: Allocator) Transliterator {
        return .{ .gpa = gpa };
    }

    pub fn deinit(t: *Transliterator) void {
        t.scratch.deinit(t.gpa);
        t.out.deinit(t.gpa);
        t.* = undefined;
    }

    /// Transliterates `text` from `from` to `to` with the custom transliteration `options`.
    ///
    /// Returns text borrowed from the transliterator: valid until its next call (copy it to keep
    /// it). The same script on both sides returns `text` itself.
    pub fn transliterate(t: *Transliterator, text: []const u8, from: Script, to: Script, options: ?CustomOptions) Error![]const u8 {
        try checkLength(text);
        if (from == to) {
            // returned as it is: checked here (else the core checks it while reading it)
            if (!std.unicode.utf8ValidateSlice(text)) return error.InvalidUtf8;
            return text;
        }
        const data = loader.get();
        const from_data = data.get(from);
        const to_data = data.get(to);
        const opts_ptr: ?*const CustomOptions = if (options) |*o| o else null;
        // keep only the custom options active for this script pair, and the rules of the
        // enabled ones in one list
        const active = try core.resolveTransliterationRules(t.gpa, data, from_data, to_data, opts_ptr, &t.scratch.rules);
        _ = try core.transliterateTextCore(t.gpa, &t.scratch, &t.out, text, from, to, from_data, to_data, &active, t.scratch.rules.items, .{});
        return t.out.items;
    }
};

/// The custom options that have an effect on the transliteration from `from` to `to`, in
/// `CustomOptions.Key` order (none for the same script).
pub fn getAllOptions(from: Script, to: Script) CustomOptionsList {
    var list: CustomOptionsList = .{};
    if (from == to) return list;
    const data = loader.get();
    const all = CustomOptions.all_enabled;
    const active = core.getActiveCustomOptions(data, data.get(from), data.get(to), &all);
    for (0..CustomOptions.keys.len) |i| {
        const key: CustomOptions.Key = @fromBackingInt(@intCast(i));
        if (active.get(key)) {
            list.buf[list.len] = key;
            list.len += 1;
        }
    }
    return list;
}

pub const CustomOptionsList = struct {
    buf: [CustomOptions.keys.len]CustomOptions.Key = undefined,
    len: usize = 0,

    pub fn slice(l: *const CustomOptionsList) []const CustomOptions.Key {
        return l.buf[0..l.len];
    }
};

/// The schwa deletion property of a brahmic script, `null` for the other scripts.
pub fn getSchwaStatusForScript(script: Script) ?bool {
    return switch (loader.get().get(script).kind) {
        .brahmic => |b| b.schwa_property,
        .other => null,
    };
}

/// Loads the script data now (it is loaded on first use otherwise). All scripts are loaded
/// together.
pub fn preloadScriptData() void {
    _ = loader.get();
}

const testing = std.testing;

test {
    _ = scripts;
    _ = custom_options;
    _ = @import("script_data/char_table.zig");
    _ = loader;
    _ = @import("transliterate/helpers.zig");
    _ = typing;
}

/// Internals for the tests and benchmarks of this package: not part of the API (they change
/// without notice).
pub const internal = struct {
    pub const core_mod = core;
    pub const loader_mod = loader;

    /// Transliterates `text` from Normal in typing mode, returns the output (owned) and the
    /// context length at the end.
    pub fn transliterateTypingMode(gpa: Allocator, text: []const u8, to: Script, options: TypingContextOptions) !struct { output: []u8, context_length: usize } {
        var scratch: core.Scratch = .{};
        defer scratch.deinit(gpa);
        var out: std.ArrayList(u8) = .empty;
        errdefer out.deinit(gpa);
        const data = loader.get();
        const no_options: CustomOptions = .{};
        const context_length = try core.transliterateTextCore(gpa, &scratch, &out, text, .normal, to, data.get(.normal), data.get(to), &no_options, &.{}, .{
            .typing_mode = true,
            .use_native_numerals = options.use_native_numerals,
            .include_inherent_vowel = options.include_inherent_vowel,
        });
        return .{ .output = try out.toOwnedSlice(gpa), .context_length = context_length };
    }
};

test "transliterate" {
    const gpa = testing.allocator;
    const out = try transliterate(gpa, "namaste", .normal, .devanagari, null);
    defer gpa.free(out);
    try testing.expectEqualStrings("नमस्ते", out);

    const same = try transliterate(gpa, "नमस्ते", .devanagari, .devanagari, null);
    defer gpa.free(same);
    try testing.expectEqualStrings("नमस्ते", same);

    try testing.expectError(error.InvalidUtf8, transliterate(gpa, "a\xffb", .normal, .devanagari, null));
}

test "transliterate frees everything when an allocation fails" {
    try testing.checkAllAllocationFailures(testing.allocator, struct {
        fn run(gpa: Allocator) !void {
            const cases = [_]struct { []const u8, Script, Script, ?CustomOptions }{
                .{ "namaste kRShNa", .normal, .devanagari, null },
                .{ "नमस्ते कृष्ण", .devanagari, .normal, null },
                .{ "नमस्ते", .devanagari, .telugu, null },
                .{ "रञ्जितरङ्ग", .devanagari, .normal, .{ .all_to_normal_replace_pancham_varga_varna_with_n = true } },
                .{ "kSha", .romanized, .sinhala, .{ .all_to_sinhala_use_conjunct_enabling_halant = true } },
                .{ "க்²ரு॑²", .tamil_extended, .devanagari, null },
                .{ "खृ॑", .devanagari, .tamil_extended, null },
            };
            for (cases) |c| {
                const out = try transliterate(gpa, c[0], c[1], c[2], c[3]);
                gpa.free(out);
            }
        }
    }.run, .{});
}

test "get all options" {
    try testing.expectEqual(0, getAllOptions(.devanagari, .devanagari).len);
    try testing.expect(getAllOptions(.devanagari, .telugu).len > 0);
    try testing.expectEqual(false, getSchwaStatusForScript(.devanagari));
    try testing.expectEqual(null, getSchwaStatusForScript(.normal));
}

test "invalid UTF-8 is an error, and the transliterator works after it" {
    const gpa = testing.allocator;
    var t: Transliterator = .init(gpa);
    defer t.deinit();
    // a truncated sequence, an overlong encoding, a surrogate, a lone continuation byte, a byte
    // that is never in UTF-8, a codepoint above U+10FFFF
    for ([_][]const u8{ "\xE0\xA4", "ka\xE0", "\xC0\xAF", "\xED\xA0\x80", "\x80", "a\xffb", "\xF4\x90\x80\x80" }) |text| {
        try testing.expectError(error.InvalidUtf8, t.transliterate(text, .normal, .devanagari, null));
        // also for the same script on both sides (the text itself would be returned)
        try testing.expectError(error.InvalidUtf8, t.transliterate(text, .devanagari, .devanagari, null));
    }
    try testing.expectEqualStrings("नमस्ते", try t.transliterate("namaste", .normal, .devanagari, null));
}

test "ownership: owned results and borrowed ones" {
    const gpa = testing.allocator;
    var t: Transliterator = .init(gpa);
    defer t.deinit();
    // the same script returns the input itself (borrowed), other scripts the transliterator's buffer
    const input = "नमस्ते";
    try testing.expectEqual(input.ptr, (try t.transliterate(input, .devanagari, .devanagari, null)).ptr);
    const a = try t.transliterate("ka", .normal, .devanagari, null);
    try testing.expectEqual(t.out.items.ptr, a.ptr);
    // `transliterate` always returns memory the caller owns, a copy for the same script
    const owned = try transliterate(gpa, input, .devanagari, .devanagari, null);
    defer gpa.free(owned);
    try testing.expect(owned.ptr != input.ptr);
}

/// Checks one transliteration (and typing) of `text`: no crash, no leak, valid UTF-8 out, or
/// `error.InvalidUtf8` for an input that is not valid UTF-8.
fn checkAnyInput(text: []const u8, from: Script, to: Script, options: ?CustomOptions) !void {
    const gpa = testing.allocator;
    const valid = std.unicode.utf8ValidateSlice(text);
    const out = transliterate(gpa, text, from, to, options) catch |err| {
        if (err == error.InvalidUtf8 and !valid) return;
        return err;
    };
    defer gpa.free(out);
    try testing.expect(valid);
    try testing.expect(std.unicode.utf8ValidateSlice(out));

    const typed = try typing.emulateTyping(gpa, text, to, .{});
    defer gpa.free(typed);
    try testing.expect(std.unicode.utf8ValidateSlice(typed));
}

fn fuzzOne(_: void, smith: *testing.Smith) anyerror!void {
    const from: Script = @fromBackingInt(smith.valueRangeLessThan(u8, 0, scripts.count));
    const to: Script = @fromBackingInt(smith.valueRangeLessThan(u8, 0, scripts.count));
    var options: CustomOptions = .{};
    for (0..CustomOptions.keys.len) |i| options.set(@fromBackingInt(@intCast(i)), smith.value(bool));
    var buf: [256]u8 = undefined;
    const text = buf[0..smith.slice(&buf)];
    try checkAnyInput(text, from, to, options);
}

// `zig build test --fuzz` fuzzes it; a plain run checks the corpus and an empty input
test "fuzz: any bytes, any script pair, any options" {
    try testing.fuzz({}, fuzzOne, .{ .corpus = &.{
        "namaste kRShNa",
        "क्ष क्‍ष ॐ",
        "க்²ரு॑² ம்",
        "\xE0\xA4",
        "ka\u{200D}Sha 10 23",
    } });
}

test "random text of every script, between every pair" {
    const lipi_data = loader.get();
    var arena_state: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    // the pieces: every text of the script data, and characters that take special paths
    var pool: std.ArrayList([]const u8) = .empty;
    for (&lipi_data.script_data) |*d| {
        for (d.krama_text_arr) |k| if (k.text.len != 0) try pool.append(arena, k.text);
        for (d.text_to_krama_map) |e| if (e.text.len != 0) try pool.append(arena, e.text);
        for (d.typing_text_to_krama_map) |e| if (e.text.len != 0) try pool.append(arena, e.text);
        for (d.custom_script_chars_arr) |e| if (e.text.len != 0) try pool.append(arena, e.text);
    }
    for ([_][]const u8{ " ", "\n", "0", "7", "~", ".", "\u{200D}", "\u{200C}", "²", "³", "⁴", "॒", "॑", "᳚", "\u{0301}", "\u{0304}", "'", "_", "x", "𑀓" }) |s| {
        try pool.append(arena, s);
    }

    var prng: std.Random.DefaultPrng = .init(0x11b1_1e4b_1ca0);
    const rand = prng.random();
    var text: std.ArrayList(u8) = .empty;
    for (0..3000) |_| {
        text.clearRetainingCapacity();
        const pieces = rand.intRangeAtMost(usize, 1, 12);
        for (0..pieces) |_| try text.appendSlice(arena, pool.items[rand.uintLessThan(usize, pool.items.len)]);
        const from: Script = @fromBackingInt(rand.uintLessThan(u8, scripts.count));
        const to: Script = @fromBackingInt(rand.uintLessThan(u8, scripts.count));
        var options: ?CustomOptions = null;
        if (rand.boolean()) {
            var o: CustomOptions = .{};
            for (0..CustomOptions.keys.len) |i| o.set(@fromBackingInt(@intCast(i)), rand.boolean());
            options = o;
        }
        checkAnyInput(text.items, from, to, options) catch |err| {
            std.debug.print("\nfailed: {s} -> {s}: \"{s}\"\n", .{ from.name(), to.name(), text.items });
            return err;
        };
    }
}
