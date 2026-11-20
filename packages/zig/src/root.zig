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
//! alias (`dev`). The input must be valid UTF-8 (`error.InvalidUtf8` otherwise).
//!
//! Memory: every function that allocates takes the allocator. `transliterate` returns memory the
//! caller owns; a `Transliterator` reuses its buffers between calls and returns text borrowed from
//! them (valid until its next call). The script data is embedded and loaded once, on first use.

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

const schema = @import("script_data/schema.zig");
const loader = @import("script_data/loader.zig");
const core = @import("transliterate/core.zig");

pub const Error = Allocator.Error || error{
    /// The input is not valid UTF-8.
    InvalidUtf8,
    /// The input is 4 GiB or longer.
    InputTooLong,
};

fn checkInput(text: []const u8) Error!void {
    if (text.len >= std.math.maxInt(u32)) return error.InputTooLong;
    if (!std.unicode.utf8ValidateSlice(text)) return error.InvalidUtf8;
}

/// Transliterates `text` from `from` to `to` with the custom transliteration `options`.
///
/// Returns the text in memory owned by the caller (free it with `gpa.free`). The same script on
/// both sides (Hindi -> Sanskrit) returns a copy of `text`.
pub fn transliterate(gpa: Allocator, text: []const u8, from: Script, to: Script, options: ?CustomOptions) Error![]u8 {
    var t: Transliterator = .init(gpa);
    defer t.deinit();
    const out = try t.transliterate(text, from, to, options);
    if (from == to) return gpa.dupe(u8, out);
    // the output buffer itself becomes the result (no copy)
    return t.out.toOwnedSlice(gpa);
}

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
        try checkInput(text);
        if (from == to) return text;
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
