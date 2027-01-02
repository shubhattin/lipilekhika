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
//! - The script data (`src/generated/script_data.txt`) is embedded, a script is decoded into static
//!   storage on its first use (thread safe): no heap allocations, and it can not fail.
//!
//! Errors leave things as they were: a `Transliterator` is usable after one, and a
//! `TypingContext` is in the state before the key, so the key can be given again.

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

const data = @import("script_data/data.zig");
const decode = @import("script_data/decode.zig");
const encoding = @import("transliterate/encoding.zig");
const Utf8 = encoding.Utf8;
const Utf16 = encoding.Utf16;
const engine = @import("transliterate/engine.zig");

pub const Error = Allocator.Error || error{
    /// The input is not valid UTF-8.
    InvalidUtf8,
};

/// Stack used by `transliterate` for the output: most texts fit in it, and are allocated once, with
/// their length.
const stack_bytes = 4096;

/// Transliterates `text` from `from` to `to` with the custom transliteration `options`.
///
/// Returns the text in memory owned by the caller (free it with `gpa.free`). The same script on
/// both sides (Hindi -> Sanskrit) returns a copy of `text`.
pub fn transliterate(gpa: Allocator, text: []const u8, from: Script, to: Script, options: ?CustomOptions) Error![]u8 {
    return transliterateOwned(Utf8, gpa, text, from, to, options);
}

/// `transliterate` for UTF-16 (in the byte order of the machine), without a conversion to UTF-8. A
/// surrogate without its other half is read as U+FFFD.
pub fn transliterateUtf16(gpa: Allocator, text: []const u16, from: Script, to: Script, options: ?CustomOptions) Allocator.Error![]u16 {
    return transliterateOwned(Utf16, gpa, text, from, to, options) catch |err| switch (err) {
        error.OutOfMemory => |e| e,
        error.InvalidUtf8 => unreachable,
    };
}

fn transliterateOwned(comptime E: type, gpa: Allocator, text: []const E.Unit, from: Script, to: Script, options: ?CustomOptions) Error![]E.Unit {
    if (from == to) {
        try checkText(E, text);
        return gpa.dupe(E.Unit, text);
    }
    var buffer: [stack_bytes / @sizeOf(E.Unit)]E.Unit = undefined;
    var out: encoding.Output(E.Unit) = .initBuffer(gpa, &buffer);
    defer out.deinit();
    try run(E, text, from, to, options, &out);
    return out.toOwned();
}

fn checkText(comptime E: type, text: []const E.Unit) Error!void {
    if (E == Utf8 and !std.unicode.utf8ValidateSlice(text)) return error.InvalidUtf8;
}

fn run(comptime E: type, text: []const E.Unit, from: Script, to: Script, options: ?CustomOptions, out: *encoding.Output(E.Unit)) Error!void {
    const Run = engine.Run(E, .text);
    var config: Run.Config = .init(decode.getScriptData(from), decode.getScriptData(to));
    var rules: [decode.max_rules]data.Rule = undefined;
    if (options) |enabled| {
        // Only the options which are for this script pair, and their rules in one list
        const active = activeOptions(enabled, from, to);
        var list: std.ArrayList(data.Rule) = .initBuffer(&rules);
        for (&decode.custom_options, 0..) |*option, i| {
            if (active.get(@fromBackingInt(@intCast(i)))) list.appendSliceAssumeCapacity(option.rules);
        }
        config.custom_rules = list.items;
        config.use_native_numerals = !active.normal_to_brahmic_keep_ascii_numerals;
        config.include_inherent_vowel = active.normal_to_brahmic_include_inherent_vowel;
        if (active.normal_to_all_use_typing_chars) config.readTypingChars();
        if (active.all_to_normal_preserve_specific_chars) config.preserved_chars = decode.getTypingMap(config.from);
        if (active.all_to_sinhala_use_conjunct_enabling_halant) config.joinWithZwj();
    }
    return Run.transliterate(&config, text, out);
}

/// The enabled options that apply to the script pair
fn activeOptions(enabled: CustomOptions, from: Script, to: Script) CustomOptions {
    var active: CustomOptions = .{};
    for (&decode.custom_options, 0..) |*option, i| {
        const key: CustomOptions.Key = @fromBackingInt(@intCast(i));
        active.set(key, enabled.get(key) and option.isFor(from, to));
    }
    return active;
}

/// Transliterates many texts, reusing its buffer between the calls (no allocation once it is large
/// enough). Not thread safe: use one per thread.
pub const Transliterator = TransliteratorOf(Utf8);
/// `Transliterator` for UTF-16, see `transliterateUtf16`.
pub const TransliteratorUtf16 = TransliteratorOf(Utf16);

fn TransliteratorOf(comptime E: type) type {
    return struct {
        out: encoding.Output(E.Unit),

        const Self = @This();

        pub fn init(gpa: Allocator) Self {
            return .{ .out = .{ .gpa = gpa } };
        }

        pub fn deinit(t: *Self) void {
            t.out.deinit();
            t.* = undefined;
        }

        /// Transliterates `text` from `from` to `to` with the custom transliteration `options`.
        ///
        /// Returns text borrowed from the transliterator: valid until its next call (copy it to keep
        /// it). The same script on both sides returns `text` itself.
        pub fn transliterate(t: *Self, text: []const E.Unit, from: Script, to: Script, options: ?CustomOptions) Error![]const E.Unit {
            if (from == to) {
                try checkText(E, text);
                return text;
            }
            // `text` can not be the last result: it is written over
            const memory = t.out.list.allocatedSlice();
            std.debug.assert(text.len == 0 or @intFromPtr(text.ptr) >= @intFromPtr(memory.ptr + memory.len) or
                @intFromPtr(text.ptr + text.len) <= @intFromPtr(memory.ptr));
            t.out.list.clearRetainingCapacity();
            try run(E, text, from, to, options, &t.out);
            return t.out.list.items;
        }
    };
}

/// The custom options that have an effect on the transliteration from `from` to `to`, in
/// `CustomOptions.Key` order (none for the same script).
pub fn getAllOptions(from: Script, to: Script) CustomOptionsList {
    var list: CustomOptionsList = .{};
    if (from == to) return list;
    for (&decode.custom_options, 0..) |*option, i| {
        if (!option.isFor(from, to)) continue;
        list.buf[list.len] = @fromBackingInt(@intCast(i));
        list.len += 1;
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
    const script_data = decode.getScriptData(script);
    return if (script_data.is_brahmic) script_data.schwa_property else null;
}

/// Decodes the data of all scripts now, less than 1 ms (else each one is on its first use, some 10
/// µs). No heap allocations.
pub fn preloadScriptData() void {
    decode.decodeAll();
}

const testing = std.testing;

test {
    _ = scripts;
    _ = custom_options;
    _ = decode;
    _ = encoding;
    _ = engine;
    _ = @import("transliterate/helpers.zig");
    _ = typing;
}

/// Internals for the tests and benchmarks of this package: not part of the API.
pub const internal = struct {
    pub fn transliterateTypingMode(gpa: Allocator, text: []const u8, to: Script, options: TypingContextOptions) !struct { output: []u8, context_length: usize } {
        const Run = engine.Run(Utf8, .typing);
        var config: Run.Config = .init(decode.getScriptData(.normal), decode.getScriptData(to));
        config.use_native_numerals = options.use_native_numerals;
        config.include_inherent_vowel = options.include_inherent_vowel;
        var out: encoding.Output(u8) = .{ .gpa = gpa };
        defer out.deinit();
        var checkpoints: engine.Checkpoints = .{};
        const result = try Run.typeText(&config, text, false, &checkpoints, &out);
        return .{ .output = try out.toOwned(), .context_length = result.context_length };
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
    for ([_][]const u8{ "\xE0\xA4", "ka\xE0", "\xC0\xAF", "\xED\xA0\x80", "\x80", "a\xffb", "\xF4\x90\x80\x80", "क\xE0\xA4", "क\x80", "k\xFF" }) |text| {
        try testing.expectError(error.InvalidUtf8, t.transliterate(text, .normal, .devanagari, null));
        try testing.expectError(error.InvalidUtf8, t.transliterate(text, .devanagari, .telugu, null));
        try testing.expectError(error.InvalidUtf8, t.transliterate(text, .devanagari, .normal, null));
        try testing.expectError(error.InvalidUtf8, t.transliterate(text, .devanagari, .devanagari, null));
    }
    try testing.expectEqualStrings("नमस्ते", try t.transliterate("namaste", .normal, .devanagari, null));
}

test "ownership: owned results and borrowed ones" {
    const gpa = testing.allocator;
    var t: Transliterator = .init(gpa);
    defer t.deinit();
    const input = "नमस्ते";
    try testing.expectEqual(input.ptr, (try t.transliterate(input, .devanagari, .devanagari, null)).ptr);
    const a = try t.transliterate("ka", .normal, .devanagari, null);
    try testing.expectEqual(t.out.list.items.ptr, a.ptr);
    const owned = try transliterate(gpa, input, .devanagari, .devanagari, null);
    defer gpa.free(owned);
    try testing.expect(owned.ptr != input.ptr);
}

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
    var arena_state: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    var pool: std.ArrayList([]const u8) = .empty;
    for (0..scripts.count) |i| {
        const script_data = decode.getScriptData(@fromBackingInt(@intCast(i)));
        const typing_map = decode.getTypingMap(script_data);
        for (script_data.krama_texts) |t| if (t.len != 0) try pool.append(arena, t);
        for (script_data.map.entries) |*entry| try pool.append(arena, entry.text);
        for (typing_map.map.entries) |*entry| try pool.append(arena, entry.text);
        for (typing_map.customs) |custom| try pool.append(arena, custom.text);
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

/// Calls `check(text, from, to, random)` with random texts for every script pair, of the characters,
/// the texts of the map and the signs of the source script
fn forRandomTexts(texts: usize, comptime check: anytype) !void {
    var prng: std.Random.DefaultPrng = .init(0xd1b5_4a32_d192_ed03);
    const random = prng.random();
    const others = [_][]const u8{
        " ",        "\n",       "~",        ".", "-", "1", "0", "q", "\x00", "\u{0304}", "\u{0323}", "\u{200D}",
        "\u{200C}", "\u{0951}", "\u{0952}",
        "é",
        "字",
        "😀",
        "्",
        "k",        "A",
    };
    for (0..scripts.count) |from_index| {
        const from: Script = @fromBackingInt(@intCast(from_index));
        const script_data = decode.getScriptData(from);
        const entries = script_data.map.entries;
        const customs = decode.getTypingMap(script_data).customs;
        for (0..scripts.count) |to_index| {
            if (from_index == to_index) continue;
            for (0..texts) |_| {
                var buffer: [512]u8 = undefined;
                var text: std.ArrayList(u8) = .initBuffer(&buffer);
                for (0..random.intRangeAtMost(usize, 1, 12)) |_| text.appendSliceAssumeCapacity(switch (random.uintLessThan(u8, 10)) {
                    0...3 => entries[random.uintLessThan(usize, entries.len)].text,
                    4...6 => script_data.krama_texts[random.uintLessThan(usize, script_data.krama_texts.len)],
                    // the signs which change what is around them come up often
                    7 => if (random.boolean()) script_data.halant else script_data.nuqta,
                    8 => if (customs.len == 0) "" else customs[random.uintLessThan(usize, customs.len)].text,
                    else => others[random.uintLessThan(usize, others.len)],
                });
                const to: Script = @fromBackingInt(@intCast(to_index));
                errdefer std.debug.print("{s} -> {s} \"{s}\"\n", .{ from.name(), to.name(), text.items });
                try check(text.items, from, to, random);
            }
        }
    }
}

fn randomOptions(random: std.Random) ?CustomOptions {
    if (random.boolean()) return null;
    var options: CustomOptions = .{};
    for (0..CustomOptions.keys.len) |i| options.set(@fromBackingInt(@intCast(i)), random.boolean());
    return options;
}

/// With and without the loop of the usual characters (which any custom rule turns off, this one never
/// applies), with the options that the loop has
fn checkUsualLoop(text: []const u8, from: Script, to: Script, _: std.Random) !void {
    const no_rule: data.Rule = .{ .direct_replace = .{ .to_replace = &.{}, .replace_with = &.{}, .replace_text = "" } };
    const Run = engine.Run(Utf8, .text);
    for ([_][2]bool{ .{ true, false }, .{ false, false }, .{ true, true } }) |options| {
        var outputs: [2]encoding.Output(u8) = @splat(.{ .gpa = testing.allocator });
        defer for (&outputs) |*out| out.deinit();
        for (&outputs, [_][]const data.Rule{ &.{}, &.{no_rule} }) |*out, rules| {
            var config: Run.Config = .init(decode.getScriptData(from), decode.getScriptData(to));
            config.use_native_numerals = options[0];
            config.include_inherent_vowel = options[1];
            config.custom_rules = rules;
            try Run.transliterate(&config, text, out);
        }
        try testing.expectEqualStrings(outputs[1].list.items, outputs[0].list.items);
    }
}

test "the loop of the usual characters gives what the general step gives" {
    try forRandomTexts(20, checkUsualLoop);
}

/// Also with a surrogate which is alone (it is U+FFFD) and with the custom options
fn checkUtf16(text: []const u8, from: Script, to: Script, random: std.Random) !void {
    const gpa = testing.allocator;
    var buffer: [512]u16 = undefined;
    var units: std.ArrayList(u16) = .initBuffer(&buffer);
    units.items.len = try std.unicode.utf8ToUtf16Le(&buffer, text);
    const at = random.uintAtMost(usize, units.items.len);
    // the text cut inside a character, or a surrogate somewhere in it
    switch (random.uintLessThan(u8, 12)) {
        0 => units.items.len = at,
        1 => units.insertAssumeCapacity(at, 0xd801),
        2 => units.insertAssumeCapacity(at, 0xdc01),
        else => {},
    }
    const options = randomOptions(random);
    const utf8 = try std.fmt.allocPrint(gpa, "{f}", .{std.unicode.fmtUtf16Le(units.items)});
    defer gpa.free(utf8);
    const expected = try transliterate(gpa, utf8, from, to, options);
    defer gpa.free(expected);
    const output = try transliterateUtf16(gpa, units.items, from, to, options);
    defer gpa.free(output);
    const output_utf8 = try std.unicode.utf16LeToUtf8Alloc(gpa, output);
    defer gpa.free(output_utf8);
    errdefer std.debug.print("{any} {any}\n", .{ options, units.items });
    try testing.expectEqualStrings(expected, output_utf8);
}

test "UTF-16 gives what UTF-8 gives" {
    try forRandomTexts(20, checkUtf16);
}

// `matcher.retractToVowel` (`kAUM`) is only tried for a match without a single krama and for ॐ
test "no other match is past a vowel and a text that is not one" {
    for (0..scripts.count) |i| {
        const script_data = decode.getScriptData(@fromBackingInt(@intCast(i)));
        if (script_data.is_brahmic) continue;
        for ([_]*const data.Map{ &script_data.map, &decode.getTypingMap(script_data).map }) |map| {
            for (map.entries) |*entry| {
                var has_vowel = false;
                var end: usize = 0;
                while (end < entry.text.len) {
                    end += Utf8.charLen(Utf8.charAt(entry.text, end));
                    const krama = map.entries[map.indexOf(entry.text[0..end]).?].krama;
                    const kind: data.ListKind = if (krama.len == 1) .ofKrama(krama[0]) else .none;
                    const is_vowel = kind == .svara or kind == .matra;
                    if (has_vowel and !is_vowel and krama.len != 0 and krama[0] >= 0) {
                        try testing.expect(entry.krama.len != 1 or entry.krama[0] <= 0);
                    }
                    has_vowel = has_vowel or is_vowel;
                }
            }
        }
    }
}
