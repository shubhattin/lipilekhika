//! Per-key typing emulation: stateful `TypingContext`, diffs for incremental UI updates, and script
//! typing-data helpers.

const std = @import("std");
const Allocator = std.mem.Allocator;
const data = @import("script_data/data.zig");
const decode = @import("script_data/decode.zig");
const encoding = @import("transliterate/encoding.zig");
const Utf8 = encoding.Utf8;
const engine = @import("transliterate/engine.zig");
const Run = engine.Run(Utf8, .typing);
const helpers = @import("transliterate/helpers.zig");
const scripts = @import("scripts.zig");
const Script = scripts.Script;

pub const Error = Allocator.Error || error{
    /// A key or text is not valid UTF-8.
    InvalidUtf8,
    /// A codepoint is a surrogate (U+D800 - U+DFFF) or above U+10FFFF.
    InvalidCodepoint,
};

/// The current time for `TypingContext.takeKeyInputAt`
pub fn nowMs(io: std.Io) i64 {
    return @intCast(@divFloor(std.Io.Timestamp.now(io, .awake).nanoseconds, std.time.ns_per_ms));
}

/// Default time in milliseconds after which the context is cleared
pub const default_auto_context_clear_time_ms: u64 = 4500;

/// Typing keeps the input of the current context: a key transliterates it from the last token on
/// (see `engine.Checkpoints`), an option change all of it. The context is cleared at a space or
/// punctuation, but a long run of letters would keep growing.
/// Once the context input is `context_trim_length` keys long, its start is committed, keeping about
/// the last `context_keep_length` (see `TypingContext.commitContextStart`). Counted in characters,
/// like the other packages, so all of them commit at the same keys.
const context_trim_length = 64;
const context_keep_length = 32;
/// Number of split points tried for one commit
const context_trim_tries = 4;

pub const TypingContextOptions = struct {
    /// The time in milliseconds after which the context is cleared, for the keys that are given with
    /// their time (`takeKeyInputAt`). `0` clears it after any pause.
    auto_context_clear_time_ms: u64 = default_auto_context_clear_time_ms,
    /// Use native numerals (`1` -> `१`)
    use_native_numerals: bool = true,
    /// - `true`: `k` -> `क` (eg. Hindi, Bengali, Gujarati)
    /// - `false`: `k` -> `क्` (eg. Sanskrit, Telugu, Tamil, Kannada)
    include_inherent_vowel: bool = false,
};

/// Result of a key in a typing context
pub const TypingDiff = struct {
    /// How much to delete before the cursor: in characters (code points), or in UTF-16 units from
    /// `takeKeyInputCharUtf16`
    to_delete_chars_count: usize,
    /// What to insert then. Borrowed from the context: valid until its next call.
    diff_add_text: []const u8,
    /// `0` if the context was cleared
    context_length: usize,
};

/// Stateful isolated context for character-by-character input typing.
///
/// It has no clock: the context is cleared after a pause only when the keys are given with their
/// time (`takeKeyInputAt`, `takeKeyInputCharAt`), else with `clearContext`.
pub const TypingContext = struct {
    gpa: Allocator,
    config: Run.Config,
    auto_context_clear_time_ms: u64,
    last_time_ms: ?i64 = null,

    curr_input: std.ArrayList(u8) = .empty,
    curr_output: std.ArrayList(u8) = .empty,
    /// The key before `curr_input` is a letter of the same word: its context was cleared as no key
    /// changes it any more, or committed. (Between two romanizations ॐ is read only at the start of
    /// a word.)
    starts_in_word: bool = false,
    /// context length returned for the last key (0 after a clear)
    curr_context_length: usize = 0,
    /// `curr_input` length at which `commitContextStart` is tried next
    next_trim_length: usize = context_trim_length,
    /// `curr_input` length in keys
    curr_input_length: usize = 0,
    /// Where the transliteration of the next key resumes: only the rest of `curr_input` is
    /// transliterated and compared (the same work for every key, not the whole context)
    checkpoints: engine.Checkpoints = .{},
    /// The output of the last key from its checkpoint on. Its memory is used again by the next key.
    last_output: encoding.Output(u8),

    pub fn init(gpa: Allocator, typing_script: Script, options: TypingContextOptions) TypingContext {
        var config: Run.Config = .init(decode.getScriptData(.normal), decode.getScriptData(typing_script));
        config.use_native_numerals = options.use_native_numerals;
        config.include_inherent_vowel = options.include_inherent_vowel;
        return .{
            .gpa = gpa,
            .config = config,
            .last_output = .{ .gpa = gpa },
            .auto_context_clear_time_ms = options.auto_context_clear_time_ms,
        };
    }

    pub fn deinit(c: *TypingContext) void {
        c.curr_input.deinit(c.gpa);
        c.curr_output.deinit(c.gpa);
        c.last_output.deinit();
        c.* = undefined;
    }

    /// Clears the context: what was typed before is not changed by the next keys.
    pub fn clearContext(c: *TypingContext) void {
        c.last_time_ms = null;
        c.curr_input.clearRetainingCapacity();
        c.curr_output.clearRetainingCapacity();
        c.starts_in_word = false;
        c.curr_context_length = 0;
        c.next_trim_length = context_trim_length;
        c.curr_input_length = 0;
        c.checkpoints = .{};
    }

    /// Commits the start of a long context, so that a long run of letters does not make each key
    /// slower (quadratic time). The input is split into a head and about the last
    /// `context_keep_length` of it, the split is only used when it does not change anything: the
    /// head and the tail transliterated on their own give the current output, and the tail keeps the
    /// whole context. The head's output is then final, the context continues with the tail.
    noinline fn commitContextStart(c: *TypingContext) Allocator.Error!void {
        @branchHint(.cold);
        // if no split point is found (or there is no memory for it), try again after some more keys
        c.next_trim_length = c.curr_input_length + context_keep_length;
        var out: encoding.Output(u8) = .{ .gpa = c.gpa };
        defer out.deinit();
        const input = c.curr_input.items;
        const output = c.curr_output.items;
        var split = input.len;
        for (1..context_keep_length + context_trim_tries) |kept| {
            split = prevBoundary(input, split);
            if (split == 0) return;
            if (kept < context_keep_length) continue;
            const head = input[0..split];
            const tail = input[split..];
            const tail_in_word = c.endsInWord(head);
            var checkpoints: engine.Checkpoints = .{};
            const typed = try typeValid(&c.config, tail, tail_in_word, &checkpoints, &out);
            const tail_len = out.list.items.len;
            if (tail_len == 0 or typed.context_length != c.curr_context_length or
                !std.mem.endsWith(u8, output, out.list.items)) continue;
            // The inherent vowel option is only for the last vyanjana of the text, not for the one of
            // the head (`kkk` is क्क्क, its head `kk` on its own would be क्क)
            var head_config = c.config;
            head_config.include_inherent_vowel = false;
            checkpoints = .{};
            _ = try typeValid(&head_config, head, c.starts_in_word, &checkpoints, &out);
            if (!std.mem.eql(u8, output[0 .. output.len - tail_len], out.list.items)) continue;

            c.starts_in_word = tail_in_word;
            c.curr_input.replaceRangeAssumeCapacity(0, split, "");
            c.curr_output.replaceRangeAssumeCapacity(0, output.len - tail_len, "");
            c.curr_input_length = kept;
            c.next_trim_length = context_trim_length;
            // the input and output were cut: start over (once) from the tail
            c.checkpoints = .{};
            return;
        }
    }

    /// Process one key, the first character of `key`. (An empty one changes nothing.)
    pub fn takeKeyInput(c: *TypingContext, key: []const u8) Error!TypingDiff {
        return c.takeKeyInputAt(key, null);
    }

    /// `takeKeyInput`, and the context is cleared first if the key before it was more than
    /// `auto_context_clear_time_ms` ago. (`now_ms`: of any clock, see `nowMs`.)
    pub fn takeKeyInputAt(c: *TypingContext, key: []const u8, now_ms: ?i64) Error!TypingDiff {
        if (!std.unicode.utf8ValidateSlice(key)) return error.InvalidUtf8;
        if (key.len == 0) return .{ .to_delete_chars_count = 0, .diff_add_text = "", .context_length = c.curr_context_length };
        return c.takeKeyInputCharAt(Utf8.charAt(key, 0), now_ms);
    }

    /// Process one character of typing input.
    pub fn takeKeyInputChar(c: *TypingContext, ch: u21) Error!TypingDiff {
        return c.takeKey(.characters, ch, null);
    }

    pub fn takeKeyInputCharAt(c: *TypingContext, ch: u21, now_ms: ?i64) Error!TypingDiff {
        return c.takeKey(.characters, ch, now_ms);
    }

    /// `takeKeyInputCharAt` for an app whose text is UTF-16: what to delete is counted in its units.
    pub fn takeKeyInputCharUtf16(c: *TypingContext, ch: u21, now_ms: ?i64) Error!TypingDiff {
        return c.takeKey(.utf16_units, ch, now_ms);
    }

    fn takeKey(c: *TypingContext, comptime deleted_unit: enum { characters, utf16_units }, ch: u21, now_ms: ?i64) Error!TypingDiff {
        var utf8: [4]u8 = undefined;
        const key = helpers.typingAlias(ch, c.config.to) orelse utf8[0 .. std.unicode.utf8Encode(ch, &utf8) catch return error.InvalidCodepoint];
        try c.curr_input.ensureUnusedCapacity(c.gpa, key.len);
        if (c.curr_input.items.len > engine.max_typed_len) c.clearContext();
        if (now_ms) |now| if (c.last_time_ms) |last| {
            if (now -| last > c.auto_context_clear_time_ms) c.clearContext();
        };

        // (if a part fails the context is as it was before the key)
        helpers.copyShort(c.curr_input.items.ptr + c.curr_input.items.len, key);
        c.curr_input.items.len += key.len;
        errdefer c.curr_input.items.len -= key.len;
        const checkpoints = c.checkpoints;
        errdefer c.checkpoints = checkpoints;
        const typed = try typeValid(&c.config, c.curr_input.items, c.starts_in_word, &c.checkpoints, &c.last_output);
        const output = c.last_output.list.items;

        // the output before `settled` is the same, compare the rest (up to the start of a character,
        // two of them can share leading bytes)
        const prev_output = c.curr_output.items[typed.settled..];
        var common = helpers.commonPrefixLen(prev_output, output);
        while (common < prev_output.len and prev_output[common] & 0xc0 == 0x80) common -= 1;
        var deleted: usize = 0;
        for (prev_output[common..]) |byte| {
            deleted += @intFromBool(byte & 0xc0 != 0x80);
            if (deleted_unit == .utf16_units) deleted += @intFromBool(byte >= 0xf0);
        }
        const added = output[common..];

        if (typed.context_length > 0) {
            const kept = typed.settled + common;
            try c.curr_output.ensureTotalCapacity(c.gpa, kept + added.len);
            c.curr_output.items.len = kept + added.len;
            helpers.copyShort(c.curr_output.items.ptr + kept, added);
            c.curr_context_length = typed.context_length;
            c.curr_input_length += 1;
            if (c.curr_input_length >= c.next_trim_length) c.commitContextStart() catch {};
        } else {
            const starts_in_word = c.endsInWord(c.curr_input.items);
            c.clearContext();
            c.starts_in_word = starts_in_word;
        }
        c.last_time_ms = now_ms;
        return .{ .to_delete_chars_count = deleted, .diff_add_text = added, .context_length = typed.context_length };
    }

    /// Whether what is typed after `input` goes on in a word (`false` if ॐ is read anywhere)
    fn endsInWord(c: *const TypingContext, input: []const u8) bool {
        return helpers.isOmOnlyAtWordStart(c.config.from, c.config.to) and helpers.isInWord(Utf8.lastChar(input));
    }

    /// Updates whether native numerals are used for the next keys.
    pub fn updateUseNativeNumerals(c: *TypingContext, use_native_numerals: bool) void {
        if (c.config.use_native_numerals == use_native_numerals) return;
        c.config.use_native_numerals = use_native_numerals;
        // the settled output was for the other option
        c.checkpoints = .{};
    }

    /// Updates whether inherent vowels are included for the next keys.
    pub fn updateIncludeInherentVowel(c: *TypingContext, include_inherent_vowel: bool) void {
        if (c.config.include_inherent_vowel == include_inherent_vowel) return;
        c.config.include_inherent_vowel = include_inherent_vowel;
        c.checkpoints = .{};
    }

    pub fn getUseNativeNumerals(c: *const TypingContext) bool {
        return c.config.use_native_numerals;
    }

    pub fn getIncludeInherentVowel(c: *const TypingContext) bool {
        return c.config.include_inherent_vowel;
    }

    /// The name of the script that is typed
    pub fn getNormalizedScript(c: *const TypingContext) []const u8 {
        return c.config.to.script.name();
    }
};

/// `Run.typeText` for a text that was checked
inline fn typeValid(
    config: *const Run.Config,
    text: []const u8,
    starts_in_word: bool,
    checkpoints: *engine.Checkpoints,
    out: *encoding.Output(u8),
) Allocator.Error!@typeInfo(@typeInfo(@TypeOf(Run.typeText)).@"fn".return_type.?).error_union.payload {
    return Run.typeText(config, text, starts_in_word, checkpoints, out) catch |err| switch (err) {
        error.OutOfMemory => |e| e,
        error.InvalidUtf8 => unreachable,
    };
}

fn prevBoundary(s: []const u8, i: usize) usize {
    var j = i - 1;
    while (j > 0 and s[j] & 0xC0 == 0x80) j -= 1;
    return j;
}

const emulate_typing_stack_bytes = 6144;

/// Emulates typing `text` key by key and returns the final output (owned by the caller).
pub fn emulateTyping(gpa: Allocator, text: []const u8, typing_script: Script, options: TypingContextOptions) Error![]u8 {
    // The buffers of the context and the result are on the stack for usual inputs, so only the
    // result is allocated, with its length.
    var stack_buf: [emulate_typing_stack_bytes]u8 = undefined;
    var buffer_first: std.heap.BufferFirstAllocator = .init(&stack_buf, gpa);
    const work_gpa = buffer_first.allocator();
    var ctx: TypingContext = .init(work_gpa, typing_script, options);
    defer ctx.deinit();
    try ctx.curr_input.ensureTotalCapacity(work_gpa, 128);
    try ctx.curr_output.ensureTotalCapacity(work_gpa, 256);
    try ctx.last_output.reserve(256);
    var result: std.ArrayList(u8) = .empty;
    defer result.deinit(work_gpa);
    try result.ensureTotalCapacity(work_gpa, if (ctx.config.to.is_brahmic) text.len *| 3 else text.len);

    var pos: usize = 0;
    while (pos < text.len) {
        const c = Utf8.charAt(text, pos);
        if (c == encoding.invalid) return error.InvalidUtf8;
        pos += Utf8.charLen(c);
        const diff = try ctx.takeKeyInputChar(c);
        truncateLastChars(&result, diff.to_delete_chars_count);
        const added = diff.diff_add_text;
        try result.ensureUnusedCapacity(work_gpa, added.len);
        helpers.copyShort(result.items.ptr + result.items.len, added);
        result.items.len += added.len;
    }
    return gpa.dupe(u8, result.items);
}

fn truncateLastChars(s: *std.ArrayList(u8), n: usize) void {
    for (0..n) |_| {
        if (s.items.len == 0) return;
        s.items.len = prevBoundary(s.items, s.items.len);
    }
}

// ---- script typing data ----

/// Type of a character in a script's list
pub const ListType = data.ListKind;

/// A character of a script and its type
pub const KramaDataItem = struct { text: []const u8, list_type: ListType };

/// The kramas of a script (owned by the caller). The same index is the same letter in every script.
pub fn getScriptKramaData(gpa: Allocator, script: Script) Error![]KramaDataItem {
    const script_data = decode.getScriptData(script);
    const items = try gpa.alloc(KramaDataItem, script_data.krama_texts.len);
    for (items, script_data.krama_texts, 0..) |*item, text, i| item.* = .{ .text = text, .list_type = listType(script_data.kramaKind(@intCast(i))) };
    return items;
}

/// (what is in no list is `anya`)
fn listType(kind: data.ListKind) ListType {
    return if (kind == .none) .anya else kind;
}

/// Every text a script reads when converting from it (the list is owned by the caller): the main
/// text of each character and its other spellings (`R^i` beside `RRi` in ITRANS, `x` for क्ष). The
/// texts which are only a step towards a longer one are included too (`O` of ITRANS, on the way to
/// `OM`), so to get the other spellings of a text keep the ones which convert to the same text as it.
pub fn getScriptInputTexts(gpa: Allocator, script: Script) Error![]const []const u8 {
    var texts: std.ArrayList([]const u8) = .empty;
    errdefer texts.deinit(gpa);
    for (decode.getScriptData(script).map.entries) |*entry| {
        if (entry.text.len != 0 and entry.isFullyRead()) try texts.append(gpa, entry.text);
    }
    return texts.toOwnedSlice(gpa);
}

/// A character, its type and the keys it is typed with
pub const TypingDataMapItem = struct {
    text: []const u8,
    list_type: ListType,
    mappings: []const []const u8,
};

/// The typing data of a script, free it with `deinit`
pub const ScriptTypingDataMap = struct {
    arena: std.heap.ArenaAllocator,
    /// The characters common across scripts
    common_krama_map: []const TypingDataMapItem,
    /// The characters of this script only
    script_specific_krama_map: []const TypingDataMapItem,

    pub fn deinit(m: *ScriptTypingDataMap) void {
        m.arena.deinit();
        m.* = undefined;
    }
};

const BuildItem = struct {
    text: []const u8,
    list_type: ListType,
    mappings: std.ArrayList([]const u8) = .empty,
};

/// The keys that each character of a script is typed with
pub fn getScriptTypingDataMap(gpa: Allocator, typing_script: Script) Error!ScriptTypingDataMap {
    var arena_state: std.heap.ArenaAllocator = .init(gpa);
    errdefer arena_state.deinit();
    const arena = arena_state.allocator();
    const script_data = decode.getScriptData(typing_script);
    const typing_map = decode.getTypingMap(script_data);

    var common: std.ArrayList(BuildItem) = .empty;
    for (script_data.krama_texts, 0..) |text, i| {
        try common.append(arena, .{ .text = text, .list_type = listType(script_data.kramaKind(@intCast(i))) });
    }
    const specific = try arena.alloc(BuildItem, typing_map.customs.len);
    for (specific, typing_map.customs) |*item, custom| item.* = .{ .text = custom.text, .list_type = listType(custom.kind) };

    var multi_krama_keys: std.ArrayList(BuildItem) = .empty;
    for (typing_map.map.entries) |*entry| {
        if (entry.text.len == 0) continue;
        if (entry.custom != data.Entry.no_custom) {
            try specific[entry.custom].mappings.append(arena, entry.text);
        } else if (entry.krama.len == 1) {
            // (one without a krama of its own is a prefix of longer keys which is a character too:
            // `sh` -> श, the start of `shh`)
            if (entry.krama[0] >= 0) try common.items[@intCast(entry.krama[0])].mappings.append(arena, entry.text);
        } else if (!entry.hasLonger() and entry.isFullyRead()) {
            // A key of several krama (`x` -> क्ष). An intermediate typing state (`AU` of `AUM`) is not
            // a key of its own
            var text: std.ArrayList(u8) = .empty;
            for (entry.krama) |krama| try text.appendSlice(arena, script_data.kramaText(krama));
            var item: BuildItem = .{ .text = text.items, .list_type = listType(script_data.kramaKind(entry.krama[entry.krama.len - 1])) };
            try item.mappings.append(arena, entry.text);
            try multi_krama_keys.append(arena, item);
        }
    }
    // the keys which are not in the typing map at all (`m` -> म), read by their character
    const normal = decode.getScriptData(.normal);
    for (normal.krama_texts, common.items, 0..) |text, *item, i| {
        const c = Utf8.charAt(text, 0);
        const is_char = text.len != 0 and text.len == Utf8.charLen(c);
        if (is_char and normal.kramaOfChar(c) == @as(i16, @intCast(i)) and typing_map.map.indexOf(text) == null) {
            try item.mappings.append(arena, text);
        }
    }
    try common.appendSlice(arena, multi_krama_keys.items);

    const common_krama_map = try mergeItems(arena, common.items);
    const script_specific_krama_map = try mergeItems(arena, specific);
    return .{
        .arena = arena_state,
        .common_krama_map = common_krama_map,
        .script_specific_krama_map = script_specific_krama_map,
    };
}

/// The items with the same text (and type) as one. A key whose character the script lacks falls back
/// to an empty text (`.a1` to the a1 mAtrA, which is the empty a mAtrA in Devanagari), nothing to
/// show for it. The context clearing `q` has no text either.
fn mergeItems(arena: Allocator, items: []const BuildItem) Error![]const TypingDataMapItem {
    var merged: std.ArrayList(BuildItem) = .empty;
    for (items) |item| {
        if (item.text.len == 0 or item.mappings.items.len == 0) continue;
        const same = for (merged.items) |*other| {
            if (other.list_type == item.list_type and std.mem.eql(u8, other.text, item.text)) break other;
        } else {
            try merged.append(arena, item);
            continue;
        };
        for (item.mappings.items) |mapping| {
            if (!containsStr(same.mappings.items, mapping)) try same.mappings.append(arena, mapping);
        }
    }
    const result = try arena.alloc(TypingDataMapItem, merged.items.len);
    for (result, merged.items) |*item, m| item.* = .{ .text = m.text, .list_type = m.list_type, .mappings = m.mappings.items };
    return result;
}

fn containsStr(list: []const []const u8, s: []const u8) bool {
    for (list) |x| if (std.mem.eql(u8, x, s)) return true;
    return false;
}

// ---- tests ----

const testing = std.testing;

test "typing context" {
    const gpa = testing.allocator;
    const out = try emulateTyping(gpa, "namaste", .devanagari, .{});
    defer gpa.free(out);
    try testing.expectEqualStrings("नमस्ते", out);
}

/// Types `text` key by key into a context, and into one that transliterates all of its input on every
/// key (its checkpoints are reset before each key), and checks that every key gives the same.
///
/// `toggles(i)`: which options to change before key `i` (the native numerals, the inherent vowel)
fn checkTypingParity(script: Script, text: []const u8, options: TypingContextOptions, toggles: anytype) !void {
    var contexts: [2]TypingContext = @splat(.init(testing.allocator, script, options));
    defer for (&contexts) |*ctx| ctx.deinit();
    const resumed, const full = .{ &contexts[0], &contexts[1] };
    var pos: usize = 0;
    var i: usize = 0;
    while (pos < text.len) : (i += 1) {
        const key = Utf8.charAt(text, pos);
        pos += Utf8.charLen(key);
        const toggle_numerals, const toggle_inherent_vowel = toggles.at(i);
        for (&contexts) |*ctx| {
            if (toggle_numerals) ctx.updateUseNativeNumerals(!ctx.getUseNativeNumerals());
            if (toggle_inherent_vowel) ctx.updateIncludeInherentVowel(!ctx.getIncludeInherentVowel());
        }
        full.checkpoints = .{};
        const diff = try resumed.takeKeyInputChar(key);
        const diff_full = try full.takeKeyInputChar(key);
        errdefer std.debug.print("{s} key {d} of \"{s}\" {any}\n", .{ script.name(), i, text, options });
        try testing.expectEqual(diff_full.to_delete_chars_count, diff.to_delete_chars_count);
        try testing.expectEqualStrings(diff_full.diff_add_text, diff.diff_add_text);
        try testing.expectEqual(diff_full.context_length, diff.context_length);
        try testing.expectEqualStrings(full.curr_output.items, resumed.curr_output.items);
        try testing.expectEqualStrings(full.curr_input.items, resumed.curr_input.items);
    }
}

const Toggles = struct {
    /// the native numerals before this key, the inherent vowel before this one
    numerals: usize = std.math.maxInt(usize),
    inherent_vowel: usize = std.math.maxInt(usize),
    /// or both of them every few keys
    often: bool = false,

    fn at(t: Toggles, i: usize) struct { bool, bool } {
        return .{ i == t.numerals or (t.often and i % 7 == 3), i == t.inherent_vowel or (t.often and i % 5 == 2) };
    }
};

const option_combos = [_]TypingContextOptions{
    .{},
    .{ .include_inherent_vowel = true },
    .{ .use_native_numerals = false },
    .{ .use_native_numerals = false, .include_inherent_vowel = true },
};

fn allScripts() [scripts.count]Script {
    var all: [scripts.count]Script = undefined;
    for (&all, 0..) |*script, i| script.* = @fromBackingInt(@intCast(i));
    return all;
}

test "checkpointed typing matches full re-transliteration on every key" {
    const texts = [_][]const u8{
        "namaskAraH kAUM k.h kqq kc k0 x #x ka\u{0069}\u{0304} k\u{0068}\u{0323} shhaShTha",
        "kakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakaka",
        "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk",
        "namaskAraM shrIkRShNa 12345 rAmaH sItA rRRi rR lRi",
        "namaskAraH shaGkhaH k.A1 123 AUM jAUM logoM",
        "namaskAraH AUM logoM kRShNa shh chh aiI .L 123 sh^ ~N ~a",
        "saMskRRitamsaMskRRitamsaMskRRitamsaMskRRitamsaMskRRitamsaMskRRitamsaMskRRitam",
        "kSh ksh kS ks k s h kaa kAA ka.a k.a a.a .. ... aa ii uu RR LL",
        "ab abc kAUMx AUMa AU AUM kau kai k_ k' k'' k_' gu~ chchh chhh",
        "jJN GY dny j~n ~n ~N Ng nG .n .m .h .N M H 0123456789",
    };
    for (allScripts()) |script| for (texts) |text| {
        for (option_combos) |options| try checkTypingParity(script, text, options, Toggles{});
        try checkTypingParity(script, text, .{}, Toggles{ .often = true });
    };
}

test "checkpointed typing matches full re-transliteration on random keys" {
    var prng: std.Random.DefaultPrng = .init(0xd1b5_4a32);
    const random = prng.random();
    // the marks change the letter before them
    const others = [_][]const u8{ " ", "a", "k", "x", "1", "~", ".", "_", "'", "\u{0304}", "\u{0323}", "\u{0951}", "AUM", "é", "字" };
    for (allScripts()) |script| {
        const keys = decode.getTypingMap(decode.getScriptData(script)).map.entries;
        for (option_combos) |options| for (0..100) |i| {
            var buffer: [256]u8 = undefined;
            var text: std.ArrayList(u8) = .initBuffer(&buffer);
            for (0..random.intRangeAtMost(usize, 1, 12)) |_| {
                const k = random.uintLessThan(usize, keys.len + 4 * others.len);
                text.appendSliceAssumeCapacity(if (k < keys.len) keys[k].text else others[(k - keys.len) % others.len]);
            }
            try checkTypingParity(script, text.items, options, Toggles{ .often = i % 4 == 0 });
        };
    }
}

test "checkpointed typing matches after an option change at any key" {
    const texts = [_][]const u8{ "kcakcak kca1k", "k.k.ak.N k1k2 kkk", "namaskAraH kAUM k.h kqq", "shh sh^ chh aiI .L 123" };
    for (allScripts()) |script| for (option_combos) |options| for (texts) |text| for (0..text.len) |at| {
        try checkTypingParity(script, text, options, Toggles{ .numerals = at });
        try checkTypingParity(script, text, options, Toggles{ .inherent_vowel = at });
    };
}

/// Words of consonants and vowels, in the keys of Normal. (Without two vowels in a row: `aa` is a key
/// for आ when typing.)
fn appendRandomWord(random: std.Random, word: *std.ArrayList(u8), consonants: []const []const u8) void {
    const starts = [_][]const u8{ "", "a", "AUM", "E" };
    const vowels = [_][]const u8{ "", "", "a", "A", "i", "I", "u", "U", "R", "RR", "LR", "E", "ai", "O", "au", "aM", "aH", "AU", "AUM", "AUMM" };
    word.appendSliceAssumeCapacity(starts[random.uintLessThan(usize, starts.len)]);
    for (0..random.intRangeAtMost(usize, 1, 4)) |_| {
        word.appendSliceAssumeCapacity(consonants[random.uintLessThan(usize, consonants.len)]);
        word.appendSliceAssumeCapacity(vowels[random.uintLessThan(usize, vowels.len)]);
    }
}

fn checkTypedText(text: []const u8, script: Script) !void {
    const gpa = testing.allocator;
    const typed = try emulateTyping(gpa, text, script, .{});
    defer gpa.free(typed);
    const expected = try @import("root.zig").transliterate(gpa, text, .normal, script, null);
    defer gpa.free(expected);
    errdefer std.debug.print("{s} \"{s}\"\n", .{ script.name(), text });
    try testing.expectEqualStrings(expected, typed);
}

// Into the romanization schemes `lAUM` was typed as l + ॐ: the context is cleared after `l`, as no
// longer key starts with it (#267)
test "typed words match their transliteration" {
    const consonants = decode.getScriptData(.normal).krama_texts[52..101];
    var prng: std.Random.DefaultPrng = .init(0x1234);
    for (allScripts()) |script| {
        var buffer: [256]u8 = undefined;
        for (consonants) |consonant| for ([_][]const u8{ "AUM", "AUMM", "AU", "aM" }) |vowel| {
            try checkTypedText(try std.fmt.bufPrint(&buffer, "{s}{s}", .{ consonant, vowel }), script);
        };
        for (0..300) |_| {
            var text: std.ArrayList(u8) = .initBuffer(&buffer);
            appendRandomWord(prng.random(), &text, consonants);
            text.appendAssumeCapacity(' ');
            appendRandomWord(prng.random(), &text, consonants);
            try checkTypedText(text.items, script);
        }
    }
}

test "a cleared context is not inside a word: the caret may be somewhere else" {
    for ([_]struct { bool, []const u8 }{ .{ false, "M" }, .{ true, "OM" } }) |case| {
        var ctx: TypingContext = .init(testing.allocator, .harvard_kyoto, .{});
        defer ctx.deinit();
        _ = try ctx.takeKeyInputChar('l');
        if (case[0]) ctx.clearContext();
        _ = try ctx.takeKeyInputChar('A');
        _ = try ctx.takeKeyInputChar('U');
        try testing.expectEqualStrings(case[1], (try ctx.takeKeyInputChar('M')).diff_add_text);
    }
}

test "the deleted characters in UTF-16 units" {
    var ctx: TypingContext = .init(testing.allocator, .brahmi, .{});
    defer ctx.deinit();
    _ = try ctx.takeKeyInputCharUtf16('k', null);
    // (the halant, a surrogate pair)
    try testing.expectEqual(2, (try ctx.takeKeyInputCharUtf16('a', null)).to_delete_chars_count);
    _ = try ctx.takeKeyInputChar('k');
    try testing.expectEqual(1, (try ctx.takeKeyInputChar('a')).to_delete_chars_count);
}

test "empty key does not change the context" {
    var ctx: TypingContext = .init(testing.allocator, .devanagari, .{});
    defer ctx.deinit();
    _ = try ctx.takeKeyInput("k");
    const diff = try ctx.takeKeyInput("");
    try testing.expectEqual(0, diff.to_delete_chars_count);
    try testing.expectEqualStrings("", diff.diff_add_text);
    try testing.expectEqual(1, diff.context_length);
    const next = try ctx.takeKeyInput("a");
    try testing.expectEqualStrings("", next.diff_add_text);
    try testing.expectEqual(1, next.to_delete_chars_count);
}

test "auto clear after the idle time" {
    var ctx: TypingContext = .init(testing.allocator, .devanagari, .{ .auto_context_clear_time_ms = 100 });
    defer ctx.deinit();
    _ = try ctx.takeKeyInputCharAt('k', 1000);
    const d1 = try ctx.takeKeyInputCharAt('a', 1050);
    try testing.expectEqual(1, d1.to_delete_chars_count);
    _ = try ctx.takeKeyInputCharAt('k', 1060);
    const d2 = try ctx.takeKeyInputCharAt('a', 2000);
    try testing.expectEqual(0, d2.to_delete_chars_count);
    try testing.expectEqualStrings("अ", d2.diff_add_text);
}

test "a long text without a context break is committed" {
    // (with the inherent vowel, the head of a run of consonants on its own lost its last halant)
    for ([_]struct { []const u8, []const u8, []const u8, bool }{
        .{ "ka", "क", "क", false },
        .{ "k", "क्", "क", true },
    }) |case| {
        var ctx: TypingContext = .init(testing.allocator, .devanagari, .{ .include_inherent_vowel = case[3] });
        defer ctx.deinit();
        var result: std.ArrayList(u8) = .empty;
        defer result.deinit(testing.allocator);
        const count = 2000;
        for (0..count) |_| for (case[0]) |key| {
            const diff = try ctx.takeKeyInputChar(key);
            truncateLastChars(&result, diff.to_delete_chars_count);
            try result.appendSlice(testing.allocator, diff.diff_add_text);
            try testing.expect(ctx.curr_input.items.len <= context_trim_length);
        };
        var rest: []const u8 = result.items;
        for (0..count - 1) |_| {
            try testing.expect(std.mem.startsWith(u8, rest, case[1]));
            rest = rest[case[1].len..];
        }
        try testing.expectEqualStrings(case[2], rest);
    }
}

test "invalid input is an error and changes nothing" {
    var ctx: TypingContext = .init(testing.allocator, .devanagari, .{});
    defer ctx.deinit();
    _ = try ctx.takeKeyInput("k");
    for ([_][]const u8{ "\xE0", "\xE0\xA4", "\xC0\xAF", "\xED\xA0\x80", "\x80", "a\xff" }) |key| {
        try testing.expectError(error.InvalidUtf8, ctx.takeKeyInput(key));
    }
    try testing.expectError(error.InvalidCodepoint, ctx.takeKeyInputChar(0xD800));
    try testing.expectError(error.InvalidCodepoint, ctx.takeKeyInputChar(0x110000));
    try testing.expectEqualStrings("k", ctx.curr_input.items);
    const d = try ctx.takeKeyInput("a");
    try testing.expectEqual(1, d.to_delete_chars_count);
    try testing.expectError(error.InvalidUtf8, emulateTyping(testing.allocator, "ka\xE0", .devanagari, .{}));
}

test "a key that failed (out of memory) can be given again" {
    const text = "namaste kRShNa kakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakaka";
    const expected = try emulateTyping(testing.allocator, text, .devanagari, .{});
    defer testing.allocator.free(expected);

    var fail_index: usize = 0;
    while (true) : (fail_index += 1) {
        var failing: std.testing.FailingAllocator = .init(testing.allocator, .{ .fail_index = fail_index });
        const gpa = failing.allocator();
        var ctx: TypingContext = .init(gpa, .devanagari, .{});
        defer ctx.deinit();
        var result: std.ArrayList(u8) = .empty;
        defer result.deinit(testing.allocator);
        var i: usize = 0;
        while (i < text.len) : (i += 1) {
            const ch = text[i];
            const diff = ctx.takeKeyInputChar(ch) catch |err| switch (err) {
                error.OutOfMemory => retry: {
                    failing.fail_index = std.math.maxInt(usize);
                    break :retry try ctx.takeKeyInputChar(ch);
                },
                else => return err,
            };
            truncateLastChars(&result, diff.to_delete_chars_count);
            try result.appendSlice(testing.allocator, diff.diff_add_text);
        }
        try testing.expectEqualStrings(expected, result.items);
        if (!failing.has_induced_failure) break;
    }
}

test "the time helper" {
    const a = nowMs(testing.io);
    const b = nowMs(testing.io);
    try testing.expect(b >= a);
    var ctx: TypingContext = .init(testing.allocator, .devanagari, .{});
    defer ctx.deinit();
    _ = try ctx.takeKeyInputAt("k", b);
    try testing.expectEqual(b, ctx.last_time_ms);
}

test "typing frees everything when an allocation fails" {
    try testing.checkAllAllocationFailures(testing.allocator, struct {
        fn run(gpa: Allocator) !void {
            const out = try emulateTyping(gpa, "namaste kRShNa tamizh", .devanagari, .{});
            gpa.free(out);
            const t2 = try emulateTyping(gpa, "kakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakaka", .tamil_extended, .{});
            gpa.free(t2);
            var m = try getScriptTypingDataMap(gpa, .devanagari);
            m.deinit();
            gpa.free(try getScriptKramaData(gpa, .telugu));
            gpa.free(try getScriptInputTexts(gpa, .itrans));
        }
    }.run, .{});
}

test "input texts include the other spellings" {
    const gpa = testing.allocator;
    const itrans = try getScriptInputTexts(gpa, .itrans);
    defer gpa.free(itrans);
    try testing.expect(containsStr(itrans, "R^i"));
    try testing.expect(containsStr(itrans, "RRi"));
    const normal = try getScriptInputTexts(gpa, .normal);
    defer gpa.free(normal);
    try testing.expect(containsStr(normal, "chh"));
}

test "typing data map" {
    var m = try getScriptTypingDataMap(testing.allocator, .devanagari);
    defer m.deinit();
    const ka = for (m.common_krama_map) |item| {
        if (std.mem.eql(u8, item.text, "क")) break item;
    } else return error.TestExpectedKa;
    try testing.expectEqual(.vyanjana, ka.list_type);
    try testing.expect(containsStr(ka.mappings, "k"));
}

test "typing data map shows the keys read from the Normal krama" {
    var m = try getScriptTypingDataMap(testing.allocator, .devanagari);
    defer m.deinit();
    for ([_]struct { []const u8, []const []const u8 }{
        .{ "म", &.{"m"} },
        .{ "ङ", &.{"G"} },
        .{ "ः", &.{"H"} },
        .{ "श", &.{"sh"} },
        .{ "व", &.{ "v", "w" } },
        .{ "०", &.{ "0", ".0" } },
        .{ "\u{095f}", &.{"yz"} },
        .{ "ऍ", &.{"aiI"} },
        .{ "ै", &.{".ai"} },
        .{ "क्ष", &.{"x"} },
    }) |case| {
        const item = for (m.common_krama_map) |item| {
            if (std.mem.eql(u8, item.text, case[0])) break item;
        } else return error.NoItem;
        for (case[1]) |key| try testing.expect(containsStr(item.mappings, key));
    }
    for ([_][]const TypingDataMapItem{ m.common_krama_map, m.script_specific_krama_map }) |items| {
        for (items) |item| try testing.expect(item.text.len != 0 and item.mappings.len != 0);
    }
}
