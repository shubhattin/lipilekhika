//! Port of `typing.rs`: per-key typing emulation (`TypingContext`), diffs for incremental UI
//! updates, and script typing-data helpers.
//!
//! The idle auto-clear needs the time of each key: pass it with `takeKeyInputAt` (the core does
//! no I/O, so it has no clock of its own; `nowMs` reads one from a `std.Io`). Without it, call
//! `clearContext` yourself.
//!
//! Errors: a call that fails (out of memory, invalid input) leaves the context as it was, so the
//! same key can be given again.

const std = @import("std");
const Allocator = std.mem.Allocator;
const loader = @import("script_data/loader.zig");
const schema = @import("script_data/schema.zig");
const ScriptData = schema.ScriptData;
const List = schema.List;
const core = @import("transliterate/core.zig");
const helpers = @import("transliterate/helpers.zig");
const Script = @import("scripts.zig").Script;
const CustomOptions = @import("custom_options.zig").CustomOptions;

pub const Error = Allocator.Error || error{
    /// A key or text is not valid UTF-8.
    InvalidUtf8,
    /// A codepoint is a surrogate (U+D800 - U+DFFF) or above U+10FFFF.
    InvalidCodepoint,
};

/// The time in milliseconds of the monotonic clock of `io`, for `takeKeyInputAt`.
pub fn nowMs(io: std.Io) i64 {
    return @intCast(@divFloor(std.Io.Timestamp.now(io, .awake).nanoseconds, std.time.ns_per_ms));
}

/// Default time in milliseconds after which the context will be cleared automatically.
pub const default_auto_context_clear_time_ms: u64 = 4500;

/// Typing keeps the input of the current context and transliterates all of it on every key.
/// Once the context input is `context_trim_length` keys long, its start is committed, keeping
/// about the last `context_keep_length` (see `commitContextStart`). Counted in codepoints.
const context_trim_length = 64;
const context_keep_length = 32;
/// Number of split points tried for one commit
const context_trim_tries = 4;

/// Options for configuring a typing context.
pub const TypingContextOptions = struct {
    /// The time in milliseconds after which the context is cleared automatically (with
    /// `takeKeyInputAt`). `0` clears it after any pause.
    auto_context_clear_time_ms: u64 = default_auto_context_clear_time_ms,
    /// Use native numerals.
    use_native_numerals: bool = true,
    /// Include inherent vowels (schwa character).
    ///
    /// - `true`: `k` -> `क` (Eg. Hindi, Bengali, Gujarati, etc.)
    /// - `false`: `k` -> `क्` (Default. Eg. Sanskrit, Telugu, Tamil, Kannada, etc.)
    include_inherent_vowel: bool = false,
};

/// Result of processing a single key in a typing context.
pub const TypingDiff = struct {
    /// Number of characters (codepoints) to delete from the current "app" input state.
    to_delete_chars_count: usize,
    /// Text to insert into the current "app" input state. Borrowed from the context: valid until
    /// its next call.
    diff_add_text: []const u8,
    /// Can be used to determine if the context should be cleared
    context_length: usize,
};

/// Stateful context for character-by-character typing input. Free it with `deinit`.
pub const TypingContext = struct {
    gpa: Allocator,
    typing_script: Script,
    use_native_numerals: bool,
    include_inherent_vowel: bool,
    auto_context_clear_time_ms: u64,
    /// time of the last key (`takeKeyInputAt`)
    last_time_ms: ?i64 = null,

    curr_input: std.ArrayList(u8) = .empty,
    curr_output: std.ArrayList(u8) = .empty,
    /// context length returned for the last key (0 after a clear)
    curr_context_length: usize = 0,
    /// `curr_input` length at which `commitContextStart` is tried next
    next_trim_length: usize = context_trim_length,
    /// `curr_input` length in codepoints (keys)
    curr_input_length: usize = 0,

    from_script_data: *const ScriptData,
    to_script_data: *const ScriptData,
    /// spare output buffers (the previous output is swapped into `spare`)
    spare: std.ArrayList(u8) = .empty,
    head: std.ArrayList(u8) = .empty,
    /// the text of the last diff
    diff: std.ArrayList(u8) = .empty,
    scratch: core.Scratch = .{},

    /// Creates a typing context for `typing_script`. No allocation happens here.
    pub fn init(gpa: Allocator, typing_script: Script, options: TypingContextOptions) TypingContext {
        const data = loader.get();
        return .{
            .gpa = gpa,
            .typing_script = typing_script,
            .use_native_numerals = options.use_native_numerals,
            .include_inherent_vowel = options.include_inherent_vowel,
            .auto_context_clear_time_ms = options.auto_context_clear_time_ms,
            .from_script_data = data.get(.normal),
            .to_script_data = data.get(typing_script),
        };
    }

    pub fn deinit(c: *TypingContext) void {
        c.curr_input.deinit(c.gpa);
        c.curr_output.deinit(c.gpa);
        c.spare.deinit(c.gpa);
        c.head.deinit(c.gpa);
        c.diff.deinit(c.gpa);
        c.scratch.deinit(c.gpa);
        c.* = undefined;
    }

    /// Clears all internal state and contexts (the buffers are kept for reuse).
    pub fn clearContext(c: *TypingContext) void {
        c.last_time_ms = null;
        c.curr_input.clearRetainingCapacity();
        c.curr_output.clearRetainingCapacity();
        c.curr_context_length = 0;
        c.next_trim_length = context_trim_length;
        c.curr_input_length = 0;
    }

    /// Transliterates `input` (the context input or a part of it, not in `out`) in typing mode
    /// into `out`. Returns the context length.
    ///
    /// `at_text_end`: the input is at the end of the typed text. Else (the head of a long
    /// context) the inherent vowel option does not apply, it is only for the last vyanjana of
    /// the text (`kkk` is क्क्क, its head `kk` on its own would be क्क).
    fn transliterateInput(c: *TypingContext, input: []const u8, at_text_end: bool, out: *std.ArrayList(u8)) Error!usize {
        const no_options: CustomOptions = .{};
        return core.transliterateTextCore(c.gpa, &c.scratch, out, input, .normal, c.typing_script, c.from_script_data, c.to_script_data, &no_options, &.{}, .{
            .typing_mode = true,
            .use_native_numerals = c.use_native_numerals,
            .include_inherent_vowel = c.include_inherent_vowel and at_text_end,
        });
    }

    /// Commits the start of a long context, so that a long run of letters does not make each key
    /// slower (quadratic time). The input is split into a head and about the last
    /// `context_keep_length` of it; the split is only used when it changes nothing: the head and
    /// the tail transliterated on their own give the current output, and the tail keeps the whole
    /// context. The head's output is then final, the context continues with the tail.
    fn commitContextStart(c: *TypingContext) Error!void {
        const input = c.curr_input.items;
        // start of the last `context_keep_length` codepoints, each try moves one back
        var split = input.len;
        var skipped: usize = 0;
        while (skipped < context_keep_length - 1 and split > 0) : (skipped += 1) split = prevBoundary(input, split);
        var tries: usize = 0;
        while (tries < context_trim_tries and split > 0) : (tries += 1) {
            split = prevBoundary(input, split);
            if (split == 0) break;
            // `spare` holds the tail output (the old output is not needed any more)
            const tail_ctx_len = try c.transliterateInput(input[split..], true, &c.spare);
            const tail = c.spare.items;
            if (tail.len != 0 and tail_ctx_len == c.curr_context_length and std.mem.endsWith(u8, c.curr_output.items, tail)) {
                _ = try c.transliterateInput(input[0..split], false, &c.head);
                const head = c.head.items;
                if (head.len + tail.len == c.curr_output.items.len and std.mem.startsWith(u8, c.curr_output.items, head)) {
                    // keep the tail of the input
                    const keep = input.len - split;
                    std.mem.copyForwards(u8, c.curr_input.items[0..keep], input[split..]);
                    c.curr_input.items.len = keep;
                    c.curr_input_length = context_keep_length + tries;
                    std.mem.swap(std.ArrayList(u8), &c.curr_output, &c.spare);
                    c.next_trim_length = context_trim_length;
                    return;
                }
            }
        }
        // no split point found, try again after some more keys
        c.next_trim_length = c.curr_input_length + context_keep_length;
    }

    /// Accepts one key (its first codepoint; `key` must be valid UTF-8) and returns the diff
    /// relative to the previous output. An empty key changes nothing. No idle auto-clear, see
    /// `takeKeyInputAt`.
    pub fn takeKeyInput(c: *TypingContext, key: []const u8) Error!TypingDiff {
        return c.takeKeyInputAt(key, null);
    }

    /// `takeKeyInput` for a key typed at `now_ms` (see `takeKeyInputCharAt`).
    pub fn takeKeyInputAt(c: *TypingContext, key: []const u8, now_ms: ?i64) Error!TypingDiff {
        if (!std.unicode.utf8ValidateSlice(key)) return error.InvalidUtf8;
        if (key.len == 0) return .{ .to_delete_chars_count = 0, .diff_add_text = "", .context_length = c.curr_context_length };
        return c.takeKeyInputCharAt(helpers.decodeAt(key), now_ms);
    }

    /// Processes one codepoint of typing input (no idle auto-clear, see `takeKeyInputCharAt`).
    pub fn takeKeyInputChar(c: *TypingContext, ch: u21) Error!TypingDiff {
        return c.takeKeyInputCharAt(ch, null);
    }

    /// Processes one codepoint of typing input typed at `now_ms` (milliseconds, any monotonic
    /// clock, eg. `nowMs(io)`): the context is cleared first when more than
    /// `auto_context_clear_time_ms` passed since the previous key. `null`: no time, no auto-clear.
    ///
    /// The returned `diff_add_text` is valid until the next call on the context.
    pub fn takeKeyInputCharAt(c: *TypingContext, ch: u21, now_ms: ?i64) Error!TypingDiff {
        const cs = helpers.CharStr.initChecked(ch) orelse return error.InvalidCodepoint;

        // Everything that can fail comes before the first change of the context, which is then
        // left as it was on an error. (The auto-clear only clears it, its buffers are kept.)
        try c.curr_input.ensureUnusedCapacity(c.gpa, cs.len);
        if (now_ms) |now| if (c.last_time_ms) |last| {
            if (now - last > @as(i64, @intCast(@min(c.auto_context_clear_time_ms, std.math.maxInt(i64))))) c.clearContext();
        };
        c.curr_input.appendSliceAssumeCapacity(cs.slice());
        c.curr_input_length += 1;
        errdefer {
            c.curr_input.items.len -= cs.len;
            c.curr_input_length -= 1;
        }
        // the new output goes into `spare`
        const context_length = try c.transliterateInput(c.curr_input.items, true, &c.spare);

        // the diff between the previous and the current output, by common prefix: the first
        // differing byte, back to the start of its codepoint (the bytes before are equal, so a
        // codepoint started before it has the same length in both)
        const prev = c.curr_output.items;
        const output = c.spare.items;
        var common = std.mem.indexOfDiff(u8, prev, output) orelse prev.len;
        while (common > 0 and common < prev.len and prev[common] & 0xC0 == 0x80) common -= 1;
        const to_delete_chars_count = helpers.codepointCount(prev[common..]);
        c.diff.clearRetainingCapacity();
        try helpers.appendSmall(c.gpa, &c.diff, output[common..]);

        if (context_length > 0) {
            // keep the new output; the old one becomes the next key's spare buffer
            std.mem.swap(std.ArrayList(u8), &c.curr_output, &c.spare);
            c.curr_context_length = context_length;
            if (c.curr_input_length >= c.next_trim_length) {
                // only saves time later: out of memory here keeps the long context instead (the key
                // itself is done, so the error is not returned)
                c.commitContextStart() catch {
                    c.next_trim_length = c.curr_input_length + context_keep_length;
                };
            }
        } else {
            c.clearContext();
        }
        c.last_time_ms = now_ms;

        return .{ .to_delete_chars_count = to_delete_chars_count, .diff_add_text = c.diff.items, .context_length = context_length };
    }

    pub fn updateUseNativeNumerals(c: *TypingContext, use_native_numerals: bool) void {
        c.use_native_numerals = use_native_numerals;
    }

    pub fn updateIncludeInherentVowel(c: *TypingContext, include_inherent_vowel: bool) void {
        c.include_inherent_vowel = include_inherent_vowel;
    }

    pub fn getUseNativeNumerals(c: *const TypingContext) bool {
        return c.use_native_numerals;
    }

    pub fn getIncludeInherentVowel(c: *const TypingContext) bool {
        return c.include_inherent_vowel;
    }

    /// The name of the script of this typing context.
    pub fn getNormalizedScript(c: *const TypingContext) []const u8 {
        return c.to_script_data.script_name;
    }
};

/// The start of the codepoint before byte offset `i` of valid UTF-8 `s`.
fn prevBoundary(s: []const u8, i: usize) usize {
    var j = i - 1;
    while (j > 0 and s[j] & 0xC0 == 0x80) j -= 1;
    return j;
}

/// Emulates typing `text` key by key and returns the final output (owned by the caller).
pub fn emulateTyping(gpa: Allocator, text: []const u8, typing_script: Script, options: TypingContextOptions) Error![]u8 {
    if (!std.unicode.utf8ValidateSlice(text)) return error.InvalidUtf8;
    var ctx: TypingContext = .init(gpa, typing_script, options);
    defer ctx.deinit();
    var result: std.ArrayList(u8) = .empty;
    errdefer result.deinit(gpa);
    var i: usize = 0;
    while (i < text.len) : (i += helpers.seqLen(text[i])) {
        const diff = try ctx.takeKeyInputChar(helpers.decodeAt(text[i..]));
        truncateLastChars(&result, diff.to_delete_chars_count);
        try helpers.appendSmall(gpa, &result, diff.diff_add_text);
    }
    return result.toOwnedSlice(gpa);
}

/// Removes the last `n` codepoints of `s`.
fn truncateLastChars(s: *std.ArrayList(u8), n: usize) void {
    var len = s.items.len;
    var left = n;
    while (left > 0 and len > 0) : (left -= 1) len = prevBoundary(s.items, len);
    s.items.len = len;
}

// ---- script typing data ----

/// Type of a character in a script's list.
pub const ListType = List.Kind;

fn listTypeOf(data: *const ScriptData, list_ref: ?i16) ListType {
    const item = data.listAt(list_ref orelse return .anya) orelse return .anya;
    return item.kind();
}

/// A character and its type.
pub const KramaDataItem = struct { text: []const u8, list_type: ListType };

/// The krama data of a script (character + type pairs), in krama order. Each script's krama array
/// has a 1:1 correspondence at the same indices. The texts point into the script data; free the
/// slice with `gpa.free`.
pub fn getScriptKramaData(gpa: Allocator, script: Script) Error![]KramaDataItem {
    const data = loader.get().get(script);
    const out = try gpa.alloc(KramaDataItem, data.krama_text_arr.len);
    for (data.krama_text_arr, out) |k, *o| o.* = .{ .text = k.text, .list_type = listTypeOf(data, k.list_ref) };
    return out;
}

/// Every text a script reads when converting from it, in the order of its script data. The texts
/// point into the script data; free the slice with `gpa.free`.
pub fn getScriptInputTexts(gpa: Allocator, script: Script) Error![]const []const u8 {
    const data = loader.get().get(script);
    var out: std.ArrayList([]const u8) = .empty;
    errdefer out.deinit(gpa);
    for (data.text_to_krama_map) |e| {
        if (e.text.len == 0) continue;
        const krama = e.map.krama orelse continue;
        if (krama.len == 0) continue;
        if (for (krama) |k| {
            if (k < 0) break true;
        } else false) continue;
        try out.append(gpa, e.text);
    }
    return out.toOwnedSlice(gpa);
}

/// An item of the typing data map: the text, its type, and the keys that type it.
pub const TypingDataMapItem = struct {
    text: []const u8,
    list_type: ListType,
    mappings: []const []const u8,
};

/// The typing data of a script. Free it with `deinit`.
pub const ScriptTypingDataMap = struct {
    arena: std.heap.ArenaAllocator,
    /// Mappings for common characters across scripts (from krama_text_arr).
    common_krama_map: []const TypingDataMapItem,
    /// Mappings for script-specific characters (from custom_script_chars_arr).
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

/// Merges items with the same text and type (keeping each mapping once), and drops the items
/// with no mapping or no text.
fn mergeDuplicateTextMappings(arena: Allocator, items: []BuildItem) Error![]const TypingDataMapItem {
    var out: std.ArrayList(BuildItem) = .empty;
    for (items) |item| {
        const existing = for (out.items) |*o| {
            if (o.list_type == item.list_type and std.mem.eql(u8, o.text, item.text)) break o;
        } else null;
        const target = existing orelse blk: {
            try out.append(arena, .{ .text = item.text, .list_type = item.list_type });
            break :blk &out.items[out.items.len - 1];
        };
        for (item.mappings.items) |m| {
            if (!containsStr(target.mappings.items, m)) try target.mappings.append(arena, m);
        }
    }
    var result: std.ArrayList(TypingDataMapItem) = .empty;
    for (out.items) |o| {
        if (o.mappings.items.len == 0 or o.text.len == 0) continue;
        try result.append(arena, .{ .text = o.text, .list_type = o.list_type, .mappings = o.mappings.items });
    }
    return result.items;
}

fn containsStr(list: []const []const u8, s: []const u8) bool {
    for (list) |x| if (std.mem.eql(u8, x, s)) return true;
    return false;
}

/// Returns the typing data map of a script: the keys that type each of its characters.
pub fn getScriptTypingDataMap(gpa: Allocator, typing_script: Script) Error!ScriptTypingDataMap {
    var arena_state: std.heap.ArenaAllocator = .init(gpa);
    errdefer arena_state.deinit();
    const arena = arena_state.allocator();
    const lipi_data = loader.get();
    const data = lipi_data.get(typing_script);

    const common = try arena.alloc(BuildItem, data.krama_text_arr.len);
    for (data.krama_text_arr, common) |k, *o| o.* = .{ .text = k.text, .list_type = listTypeOf(data, k.list_ref) };
    const specific = try arena.alloc(BuildItem, data.custom_script_chars_arr.len);
    for (data.custom_script_chars_arr, specific) |k, *o| o.* = .{ .text = k.text, .list_type = listTypeOf(data, k.list_ref) };

    // A key without a krama in the typing map is read from the Normal krama (Step 2 of the
    // transliteration), the first index of its text wins
    const normal = lipi_data.get(.normal);
    const NormalKrama = struct { text: []const u8, index: usize };
    var normal_krama_index: std.ArrayList(NormalKrama) = .empty;
    for (normal.krama_text_arr, 0..) |k, i| {
        if (k.text.len == 0) continue;
        if (for (normal_krama_index.items) |n| {
            if (std.mem.eql(u8, n.text, k.text)) break true;
        } else false) continue;
        try normal_krama_index.append(arena, .{ .text = k.text, .index = i });
    }
    const kramaIndexOfNormalText = struct {
        fn f(list: []const NormalKrama, text: []const u8) ?usize {
            for (list) |n| if (std.mem.eql(u8, n.text, text)) return n.index;
            return null;
        }
    }.f;

    var typing_map_texts: std.StringHashMapUnmanaged(void) = .empty;
    var multi_krama_keys: std.ArrayList(BuildItem) = .empty;

    for (data.typing_text_to_krama_map) |e| {
        const normal_text = e.text;
        const item = e.map;
        try typing_map_texts.put(arena, normal_text, {});
        if (normal_text.len == 0) continue;

        if (item.custom_back_ref == null and (item.krama == null or item.krama.?.len == 0)) {
            // a prefix of longer keys which is a character too (`sh` -> श, the start of `shh`)
            if (kramaIndexOfNormalText(normal_krama_index.items, normal_text)) |ki| {
                if (ki < common.len) try common[ki].mappings.append(arena, normal_text);
            }
            continue;
        }

        if (item.custom_back_ref) |back_ref| {
            if (back_ref >= 0 and @as(usize, @intCast(back_ref)) < specific.len) {
                try specific[@intCast(back_ref)].mappings.append(arena, normal_text);
            }
        } else if (item.krama) |krama| {
            if (krama.len == 1) {
                const ki = krama[0];
                if (ki >= 0 and @as(usize, @intCast(ki)) < common.len) {
                    try common[@intCast(ki)].mappings.append(arena, normal_text);
                }
            } else if ((item.next == null or item.next.?.len == 0) and for (krama) |k| {
                if (k < 0) break false;
            } else true) {
                // A key of several krama (`x` -> क्ष). An intermediate typing state (`AU` of
                // `AUM`) is not a key of its own
                var text: std.ArrayList(u8) = .empty;
                for (krama) |k| {
                    if (@as(usize, @intCast(k)) < data.krama_text_arr.len) try text.appendSlice(arena, data.krama_text_arr[@intCast(k)].text);
                }
                const last: usize = @intCast(krama[krama.len - 1]);
                const list_type: ListType = if (last < data.krama_text_arr.len) listTypeOf(data, data.krama_text_arr[last].list_ref) else .anya;
                var mappings: std.ArrayList([]const u8) = .empty;
                try mappings.append(arena, normal_text);
                try multi_krama_keys.append(arena, .{ .text = text.items, .list_type = list_type, .mappings = mappings });
            }
        }
    }

    // the keys which are not in the typing map at all (`m` -> म), read by their codepoint
    for (normal_krama_index.items) |n| {
        if (typing_map_texts.contains(n.text) or helpers.codepointCount(n.text) != 1) continue;
        if (n.index < common.len) try common[n.index].mappings.append(arena, n.text);
    }

    var all_common: std.ArrayList(BuildItem) = .empty;
    try all_common.appendSlice(arena, common);
    try all_common.appendSlice(arena, multi_krama_keys.items);

    // all allocations first: the arena state is copied into the result last
    const common_krama_map = try mergeDuplicateTextMappings(arena, all_common.items);
    const script_specific_krama_map = try mergeDuplicateTextMappings(arena, specific);
    return .{
        .arena = arena_state,
        .common_krama_map = common_krama_map,
        .script_specific_krama_map = script_specific_krama_map,
    };
}

const testing = std.testing;

test "typing context" {
    const gpa = testing.allocator;
    const out = try emulateTyping(gpa, "namaste", .devanagari, .{});
    defer gpa.free(out);
    try testing.expectEqualStrings("नमस्ते", out);
}

test "empty key does not change the context" {
    var ctx: TypingContext = .init(testing.allocator, .devanagari, .{});
    defer ctx.deinit();
    _ = try ctx.takeKeyInput("k");
    const diff = try ctx.takeKeyInput("");
    try testing.expectEqual(0, diff.to_delete_chars_count);
    try testing.expectEqualStrings("", diff.diff_add_text);
    try testing.expectEqual(1, diff.context_length);
    // क् + a -> क: the halant is deleted
    const next = try ctx.takeKeyInput("a");
    try testing.expectEqualStrings("", next.diff_add_text);
    try testing.expectEqual(1, next.to_delete_chars_count);
}

test "auto clear after the idle time" {
    var ctx: TypingContext = .init(testing.allocator, .devanagari, .{ .auto_context_clear_time_ms = 100 });
    defer ctx.deinit();
    _ = try ctx.takeKeyInputCharAt('k', 1000);
    // within the time: the context goes on (क् + a -> क)
    const d1 = try ctx.takeKeyInputCharAt('a', 1050);
    try testing.expectEqual(1, d1.to_delete_chars_count);
    _ = try ctx.takeKeyInputCharAt('k', 1060);
    // after a pause: a new context (no deletion, a separate vowel)
    const d2 = try ctx.takeKeyInputCharAt('a', 2000);
    try testing.expectEqual(0, d2.to_delete_chars_count);
    try testing.expectEqualStrings("अ", d2.diff_add_text);
}

test "long context is committed" {
    const gpa = testing.allocator;
    const text = "kakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakaka";
    const out = try emulateTyping(gpa, text, .devanagari, .{});
    defer gpa.free(out);
    const direct = try @import("root.zig").transliterate(gpa, text, .normal, .devanagari, null);
    defer gpa.free(direct);
    try testing.expectEqualStrings(direct, out);
}

test "the diff is by codepoint" {
    // outputs that share the first bytes of a codepoint: क (E0 A4 95) and ख (E0 A4 96)
    var ctx: TypingContext = .init(testing.allocator, .devanagari, .{});
    defer ctx.deinit();
    try ctx.curr_output.appendSlice(testing.allocator, "कक");
    try ctx.spare.appendSlice(testing.allocator, "कख");
    // (as in takeKeyInputCharAt)
    const prev = ctx.curr_output.items;
    const output = ctx.spare.items;
    var common = std.mem.indexOfDiff(u8, prev, output) orelse prev.len;
    while (common > 0 and common < prev.len and prev[common] & 0xC0 == 0x80) common -= 1;
    try testing.expectEqual("क".len, common);
    // every key of a long text: the diffs give the same output as transliterating it at once
    const text = "kakhagaghaGa chaChajajhaJa TaThaDaDhaNa tathadadhana pa pha ba bha ma kSha j~ja shrI";
    const typed = try emulateTyping(testing.allocator, text, .devanagari, .{});
    defer testing.allocator.free(typed);
    const direct = try @import("root.zig").transliterate(testing.allocator, text, .normal, .devanagari, null);
    defer testing.allocator.free(direct);
    try testing.expectEqualStrings(direct, typed);
}

test "invalid input is an error and changes nothing" {
    var ctx: TypingContext = .init(testing.allocator, .devanagari, .{});
    defer ctx.deinit();
    _ = try ctx.takeKeyInput("k");
    // a truncated sequence, an overlong encoding, a surrogate, a lone continuation byte
    for ([_][]const u8{ "\xE0", "\xE0\xA4", "\xC0\xAF", "\xED\xA0\x80", "\x80", "a\xff" }) |key| {
        try testing.expectError(error.InvalidUtf8, ctx.takeKeyInput(key));
    }
    try testing.expectError(error.InvalidCodepoint, ctx.takeKeyInputChar(0xD800));
    try testing.expectError(error.InvalidCodepoint, ctx.takeKeyInputChar(0x110000));
    try testing.expectEqualStrings("k", ctx.curr_input.items);
    // the context goes on as if the bad keys were not there: क् + a -> क
    const d = try ctx.takeKeyInput("a");
    try testing.expectEqual(1, d.to_delete_chars_count);
    try testing.expectError(error.InvalidUtf8, emulateTyping(testing.allocator, "ka\xE0", .devanagari, .{}));
}

test "a key that failed (out of memory) can be given again" {
    const text = "namaste kRShNa kakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakaka";
    const expected = try emulateTyping(testing.allocator, text, .devanagari, .{});
    defer testing.allocator.free(expected);

    // fail allocation number `fail_index` (once), retry that key, and get the same output
    var fail_index: usize = 0;
    while (true) : (fail_index += 1) {
        var failing: std.testing.FailingAllocator = .init(testing.allocator, .{ .fail_index = fail_index });
        const gpa = failing.allocator();
        var ctx: TypingContext = .init(gpa, .devanagari, .{});
        defer ctx.deinit();
        var result: std.ArrayList(u8) = .empty;
        defer result.deinit(testing.allocator);
        var i: usize = 0;
        while (i < text.len) : (i += helpers.seqLen(text[i])) {
            const ch = helpers.decodeAt(text[i..]);
            const diff = ctx.takeKeyInputChar(ch) catch |err| switch (err) {
                error.OutOfMemory => retry: {
                    // the allocator fails from then on: let it succeed for the retry
                    failing.fail_index = std.math.maxInt(usize);
                    break :retry try ctx.takeKeyInputChar(ch);
                },
                else => return err,
            };
            truncateLastChars(&result, diff.to_delete_chars_count);
            try result.appendSlice(testing.allocator, diff.diff_add_text);
        }
        try testing.expectEqualStrings(expected, result.items);
        if (!failing.has_induced_failure) break; // every allocation was made to fail once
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
