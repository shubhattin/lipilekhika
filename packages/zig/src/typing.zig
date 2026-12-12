//! Port of `typing.rs`: per-key typing emulation (`TypingContext`), diffs for incremental UI
//! updates, and script typing-data helpers.
//!
//! Optimized for O(1) work and zero heap allocations per keystroke in steady state:
//! - Incremental checkpointing: saves `(in_pos, out_len, prev_ctx)` right before the last
//!   unsettled token, so each keystroke only transliterates the 1-2 byte unsettled tail and diffs
//!   only the 3-6 byte tail output (mathematically identical to full re-transliteration).
//! - Direct fast paths for both `Normal -> Brahmic` and `Normal -> Other` (`trusted_utf8 = true`).
//! - Zero-copy `diff_add_text` referencing `curr_output` / `spare` directly.
//! - Stack-backed output buffer inside `emulateTyping` (1 exact allocation per call).

const std = @import("std");
const Allocator = std.mem.Allocator;
const loader = @import("script_data/loader.zig");
const schema = @import("script_data/schema.zig");
const ScriptData = schema.ScriptData;
const ListKind = schema.ListKind;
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

pub fn nowMs(io: std.Io) i64 {
    return @intCast(@divFloor(std.Io.Timestamp.now(io, .awake).nanoseconds, std.time.ns_per_ms));
}

pub const default_auto_context_clear_time_ms: u64 = 4500;

const context_trim_length = 64;
const context_keep_length = 32;
const context_trim_tries = 4;

pub const TypingContextOptions = struct {
    auto_context_clear_time_ms: u64 = default_auto_context_clear_time_ms,
    use_native_numerals: bool = true,
    include_inherent_vowel: bool = false,
};

pub const TypingDiff = struct {
    to_delete_chars_count: usize,
    /// Borrowed from the context: valid until its next call.
    diff_add_text: []const u8,
    context_length: usize,
};

pub const TypingContext = struct {
    gpa: Allocator,
    typing_script: Script,
    use_native_numerals: bool,
    include_inherent_vowel: bool,
    auto_context_clear_time_ms: u64,
    last_time_ms: ?i64 = null,

    curr_input: std.ArrayList(u8) = .empty,
    curr_output: std.ArrayList(u8) = .empty,
    curr_context_length: usize = 0,
    next_trim_length: usize = context_trim_length,
    curr_input_length: usize = 0,
    /// Incremental checkpoint (settled prefix of `curr_input` / `curr_output`).
    checkpoint: core.TypingCheckpoint = .{},

    from_script_data: *const ScriptData,
    to_script_data: *const ScriptData,
    spare: std.ArrayList(u8) = .empty,
    head: std.ArrayList(u8) = .empty,
    /// Only populated on the rare `commitContextStart` trim path.
    diff: std.ArrayList(u8) = .empty,
    scratch: core.Scratch = .{},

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

    pub fn clearContext(c: *TypingContext) void {
        c.last_time_ms = null;
        c.curr_input.clearRetainingCapacity();
        c.curr_output.clearRetainingCapacity();
        c.curr_context_length = 0;
        c.next_trim_length = context_trim_length;
        c.curr_input_length = 0;
        c.checkpoint = .{};
    }

    /// Full (non-checkpointed) transliteration used by `commitContextStart` and fallback scripts
    /// (Tamil-Extended, Normal).
    fn transliterateInputFull(c: *TypingContext, input: []const u8, at_text_end: bool, out: *std.ArrayList(u8)) Error!usize {
        const include_inherent_vowel = c.include_inherent_vowel and at_text_end;
        if (c.typing_script != .tamil_extended) {
            if (c.to_script_data.kind == .brahmic) {
                const b = c.to_script_data.kind.brahmic;
                const r = core.transliterateOtherToBrahmicFast(
                    true,
                    true,
                    false,
                    false,
                    c.gpa,
                    out,
                    null,
                    input,
                    0,
                    .{},
                    c.from_script_data,
                    c.to_script_data,
                    b.halant,
                    b.nuqta,
                    c.use_native_numerals,
                    include_inherent_vowel,
                ) catch |err| switch (err) {
                    error.OutOfMemory => return error.OutOfMemory,
                    error.InvalidUtf8 => unreachable,
                };
                return r.context_length;
            } else if (c.typing_script != .normal) {
                const om_word_start = helpers.isStandardScheme(c.typing_script);
                const r = core.transliterateOtherToOtherFast(
                    true,
                    true,
                    false,
                    c.gpa,
                    out,
                    null,
                    input,
                    0,
                    .{},
                    c.from_script_data,
                    c.to_script_data,
                    c.use_native_numerals,
                    om_word_start,
                ) catch |err| switch (err) {
                    error.OutOfMemory => return error.OutOfMemory,
                    error.InvalidUtf8 => unreachable,
                };
                return r.context_length;
            }
        }
        const no_options: CustomOptions = .{};
        return core.transliterateTextCore(true, c.gpa, &c.scratch, out, input, .normal, c.typing_script, c.from_script_data, c.to_script_data, &no_options, &.{}, .{
            .typing_mode = true,
            .use_native_numerals = c.use_native_numerals,
            .include_inherent_vowel = include_inherent_vowel,
        });
    }

    noinline fn commitContextStart(c: *TypingContext) Error!void {
        @branchHint(.cold);
        const input = c.curr_input.items;
        var split = input.len;
        var skipped: usize = 0;
        while (skipped < context_keep_length - 1 and split > 0) : (skipped += 1) split = prevBoundary(input, split);
        var tries: usize = 0;
        while (tries < context_trim_tries and split > 0) : (tries += 1) {
            split = prevBoundary(input, split);
            if (split == 0) break;
            const tail_ctx_len = try c.transliterateInputFull(input[split..], true, &c.spare);
            const tail = c.spare.items;
            if (tail.len != 0 and tail_ctx_len == c.curr_context_length and std.mem.endsWith(u8, c.curr_output.items, tail)) {
                _ = try c.transliterateInputFull(input[0..split], false, &c.head);
                const head = c.head.items;
                if (head.len + tail.len == c.curr_output.items.len and std.mem.startsWith(u8, c.curr_output.items, head)) {
                    const keep = input.len - split;
                    std.mem.copyForwards(u8, c.curr_input.items[0..keep], input[split..]);
                    c.curr_input.items.len = keep;
                    c.curr_input_length = context_keep_length + tries;
                    std.mem.swap(std.ArrayList(u8), &c.curr_output, &c.spare);
                    c.next_trim_length = context_trim_length;
                    c.checkpoint = .{};
                    return;
                }
            }
        }
        c.next_trim_length = c.curr_input_length + context_keep_length;
    }

    pub fn takeKeyInput(c: *TypingContext, key: []const u8) Error!TypingDiff {
        return c.takeKeyInputAt(key, null);
    }

    pub fn takeKeyInputAt(c: *TypingContext, key: []const u8, now_ms: ?i64) Error!TypingDiff {
        if (!std.unicode.utf8ValidateSlice(key)) return error.InvalidUtf8;
        if (key.len == 0) return .{ .to_delete_chars_count = 0, .diff_add_text = "", .context_length = c.curr_context_length };
        return c.takeKeyInputCharAt(helpers.decodeAt(key), now_ms);
    }

    pub fn takeKeyInputChar(c: *TypingContext, ch: u21) Error!TypingDiff {
        return c.takeKeyInputCharAt(ch, null);
    }

    pub fn takeKeyInputCharAt(c: *TypingContext, ch: u21, now_ms: ?i64) Error!TypingDiff {
        var utf8_buf: [4]u8 = undefined;
        const key_len: usize = if (ch < 0x80) blk: {
            @branchHint(.likely);
            utf8_buf[0] = @intCast(ch);
            break :blk 1;
        } else blk: {
            const cs = helpers.CharStr.initChecked(ch) orelse return error.InvalidCodepoint;
            @memcpy(utf8_buf[0..cs.len], cs.slice());
            break :blk cs.len;
        };

        try c.curr_input.ensureUnusedCapacity(c.gpa, key_len);
        if (now_ms) |now| if (c.last_time_ms) |last| {
            if (now - last > @as(i64, @intCast(@min(c.auto_context_clear_time_ms, std.math.maxInt(i64))))) c.clearContext();
        };
        c.curr_input.appendSliceAssumeCapacity(utf8_buf[0..key_len]);
        c.curr_input_length += 1;
        errdefer {
            c.curr_input.items.len -= key_len;
            c.curr_input_length -= 1;
        }

        // Incremental checkpointed fast path for plain Brahmic and plain Other (non-Normal) scripts.
        const use_checkpoint = c.typing_script != .tamil_extended and c.typing_script != .normal;
        if (use_checkpoint) {
            const old_cp = c.checkpoint;
            const res: core.CheckpointResult = if (c.to_script_data.kind == .brahmic) blk: {
                const b = c.to_script_data.kind.brahmic;
                if (c.use_native_numerals and !c.include_inherent_vowel) {
                    @branchHint(.likely);
                    break :blk core.transliterateOtherToBrahmicFast(
                        true,
                        true,
                        true,
                        true,
                        c.gpa,
                        &c.spare,
                        null,
                        c.curr_input.items,
                        old_cp.in_pos,
                        old_cp.prev_ctx,
                        c.from_script_data,
                        c.to_script_data,
                        b.halant,
                        b.nuqta,
                        true,
                        false,
                    ) catch |err| switch (err) {
                        error.OutOfMemory => return error.OutOfMemory,
                        error.InvalidUtf8 => unreachable,
                    };
                }
                break :blk core.transliterateOtherToBrahmicFast(
                    true,
                    true,
                    true,
                    false,
                    c.gpa,
                    &c.spare,
                    null,
                    c.curr_input.items,
                    old_cp.in_pos,
                    old_cp.prev_ctx,
                    c.from_script_data,
                    c.to_script_data,
                    b.halant,
                    b.nuqta,
                    c.use_native_numerals,
                    c.include_inherent_vowel,
                ) catch |err| switch (err) {
                    error.OutOfMemory => return error.OutOfMemory,
                    error.InvalidUtf8 => unreachable,
                };
            } else blk: {
                const om_word_start = helpers.isStandardScheme(c.typing_script);
                break :blk core.transliterateOtherToOtherFast(
                    true,
                    true,
                    true,
                    c.gpa,
                    &c.spare,
                    null,
                    c.curr_input.items,
                    old_cp.in_pos,
                    old_cp.prev_ctx,
                    c.from_script_data,
                    c.to_script_data,
                    c.use_native_numerals,
                    om_word_start,
                ) catch |err| switch (err) {
                    error.OutOfMemory => return error.OutOfMemory,
                    error.InvalidUtf8 => unreachable,
                };
            };

            // Only diff the unsettled tail (`curr_output[old_cp.out_len..]` vs `spare`), since the
            // prefix `0..old_cp.out_len` is provably unchanged.
            const prev_tail = c.curr_output.items[old_cp.out_len..];
            const new_tail = c.spare.items;
            var common_tail: usize = 0;
            var to_delete_chars_count: usize = 0;
            if (prev_tail.len != 0) {
                common_tail = helpers.commonPrefixBytes(prev_tail, new_tail);
                while (common_tail > 0 and common_tail < prev_tail.len and (prev_tail[common_tail] & 0xC0) == 0x80) common_tail -= 1;
                if (common_tail < prev_tail.len) {
                    to_delete_chars_count = helpers.codepointCount(prev_tail[common_tail..]);
                }
            }
            const add_slice = new_tail[common_tail..];

            var diff_slice: []const u8 = undefined;
            if (res.context_length > 0) {
                const keep_len = old_cp.out_len + common_tail;
                if (c.curr_input_length >= c.next_trim_length) {
                    @branchHint(.cold);
                    c.diff.clearRetainingCapacity();
                    try helpers.appendSmall(c.gpa, &c.diff, add_slice);
                    try c.curr_output.ensureTotalCapacity(c.gpa, keep_len + add_slice.len);
                    c.curr_output.items.len = keep_len;
                    c.curr_output.appendSliceAssumeCapacity(add_slice);
                    c.curr_context_length = res.context_length;
                    c.checkpoint = .{
                        .in_pos = res.next_in_pos,
                        .out_len = old_cp.out_len + res.tail_settled_len,
                        .prev_ctx = res.next_prev_ctx,
                    };
                    c.commitContextStart() catch {
                        c.next_trim_length = c.curr_input_length + context_keep_length;
                    };
                    diff_slice = c.diff.items;
                } else {
                    try c.curr_output.ensureTotalCapacity(c.gpa, keep_len + add_slice.len);
                    c.curr_output.items.len = keep_len;
                    c.curr_output.appendSliceAssumeCapacity(add_slice);
                    c.curr_context_length = res.context_length;
                    c.checkpoint = .{
                        .in_pos = res.next_in_pos,
                        .out_len = old_cp.out_len + res.tail_settled_len,
                        .prev_ctx = res.next_prev_ctx,
                    };
                    diff_slice = c.curr_output.items[keep_len..];
                }
            } else {
                c.clearContext();
                diff_slice = c.spare.items[common_tail..];
            }
            c.last_time_ms = now_ms;
            return .{
                .to_delete_chars_count = to_delete_chars_count,
                .diff_add_text = diff_slice,
                .context_length = res.context_length,
            };
        }

        // Non-checkpointed path (Tamil-Extended, Normal).
        const context_length = try c.transliterateInputFull(c.curr_input.items, true, &c.spare);
        const prev = c.curr_output.items;
        const output = c.spare.items;
        var common: usize = 0;
        var to_delete_chars_count: usize = 0;
        if (prev.len != 0) {
            common = helpers.commonPrefixBytes(prev, output);
            while (common > 0 and common < prev.len and (prev[common] & 0xC0) == 0x80) common -= 1;
            if (common < prev.len) {
                to_delete_chars_count = helpers.codepointCount(prev[common..]);
            }
        }

        var diff_slice: []const u8 = undefined;
        if (context_length > 0) {
            if (c.curr_input_length >= c.next_trim_length) {
                @branchHint(.cold);
                c.diff.clearRetainingCapacity();
                try helpers.appendSmall(c.gpa, &c.diff, output[common..]);
                std.mem.swap(std.ArrayList(u8), &c.curr_output, &c.spare);
                c.curr_context_length = context_length;
                c.commitContextStart() catch {
                    c.next_trim_length = c.curr_input_length + context_keep_length;
                };
                diff_slice = c.diff.items;
            } else {
                std.mem.swap(std.ArrayList(u8), &c.curr_output, &c.spare);
                c.curr_context_length = context_length;
                diff_slice = c.curr_output.items[common..];
            }
        } else {
            c.clearContext();
            diff_slice = c.spare.items[common..];
        }
        c.last_time_ms = now_ms;

        return .{
            .to_delete_chars_count = to_delete_chars_count,
            .diff_add_text = diff_slice,
            .context_length = context_length,
        };
    }

    pub fn updateUseNativeNumerals(c: *TypingContext, use_native_numerals: bool) void {
        if (c.use_native_numerals != use_native_numerals) {
            c.use_native_numerals = use_native_numerals;
            c.checkpoint = .{};
        }
    }

    pub fn updateIncludeInherentVowel(c: *TypingContext, include_inherent_vowel: bool) void {
        if (c.include_inherent_vowel != include_inherent_vowel) {
            c.include_inherent_vowel = include_inherent_vowel;
            c.checkpoint = .{};
        }
    }

    pub fn getUseNativeNumerals(c: *const TypingContext) bool {
        return c.use_native_numerals;
    }

    pub fn getIncludeInherentVowel(c: *const TypingContext) bool {
        return c.include_inherent_vowel;
    }

    pub fn getNormalizedScript(c: *const TypingContext) []const u8 {
        return c.to_script_data.script_name;
    }
};

fn prevBoundary(s: []const u8, i: usize) usize {
    var j = i - 1;
    while (j > 0 and s[j] & 0xC0 == 0x80) j -= 1;
    return j;
}

const emulate_typing_stack_bytes = 6144;

/// Emulates typing `text` key by key and returns the final output (owned by the caller).
pub fn emulateTyping(gpa: Allocator, text: []const u8, typing_script: Script, options: TypingContextOptions) Error![]u8 {
    if (!std.unicode.utf8ValidateSlice(text)) return error.InvalidUtf8;
    // Working buffers of `TypingContext` AND the accumulating result live on the stack for
    // normal inputs, so only the final exact-sized output slice is allocated from `gpa`.
    var stack_buf: [emulate_typing_stack_bytes]u8 = undefined;
    var bf: std.heap.BufferFirstAllocator = .init(&stack_buf, gpa);
    const work_gpa = bf.allocator();
    var ctx: TypingContext = .init(work_gpa, typing_script, options);
    defer ctx.deinit();

    // Pre-size context buffers once in the stack buffer to avoid geometric resizing per case.
    try ctx.curr_input.ensureTotalCapacity(work_gpa, 128);
    try ctx.curr_output.ensureTotalCapacity(work_gpa, 256);
    try ctx.spare.ensureTotalCapacity(work_gpa, 256);

    var result: std.ArrayList(u8) = .empty;
    defer result.deinit(work_gpa);
    const est_cap = if (ctx.to_script_data.isBrahmic()) text.len *| 3 else text.len;
    if (est_cap > 0) try result.ensureTotalCapacity(work_gpa, est_cap);

    var i: usize = 0;
    while (i < text.len) {
        const d = helpers.decodeUnchecked(text, i);
        i += d.len;
        const diff = try ctx.takeKeyInputChar(d.cp);
        if (diff.to_delete_chars_count > 0) {
            truncateLastChars(&result, diff.to_delete_chars_count);
        }
        if (diff.diff_add_text.len > 0) {
            try helpers.appendSmall(work_gpa, &result, diff.diff_add_text);
        }
    }
    return gpa.dupe(u8, result.items);
}

fn truncateLastChars(s: *std.ArrayList(u8), n: usize) void {
    var len = s.items.len;
    var left = n;
    while (left > 0 and len > 0) : (left -= 1) len = prevBoundary(s.items, len);
    s.items.len = len;
}

// ---- script typing data ----

pub const ListType = ListKind;

pub const KramaDataItem = struct { text: []const u8, list_type: ListType };

pub fn getScriptKramaData(gpa: Allocator, script: Script) Error![]KramaDataItem {
    const data = loader.get().get(script);
    const out = try gpa.alloc(KramaDataItem, data.krama_meta.len);
    for (data.krama_meta, out, 0..) |m, *o, i| {
        o.* = .{ .text = data.kramaTextOfIndex(i), .list_type = ListType.fromTag(m.kind) };
    }
    return out;
}

pub fn getScriptInputTexts(gpa: Allocator, script: Script) Error![]const []const u8 {
    const data = loader.get().get(script);
    var out: std.ArrayList([]const u8) = .empty;
    errdefer out.deinit(gpa);
    const map = data.text_to_krama_map;
    for (0..map.len()) |i| {
        const t = map.text(i);
        if (t.len == 0) continue;
        const krama = map.krama(i) orelse continue;
        if (krama.len == 0) continue;
        if (for (krama) |k| {
            if (k < 0) break true;
        } else false) continue;
        try out.append(gpa, t);
    }
    return out.toOwnedSlice(gpa);
}

pub const TypingDataMapItem = struct {
    text: []const u8,
    list_type: ListType,
    mappings: []const []const u8,
};

pub const ScriptTypingDataMap = struct {
    arena: std.heap.ArenaAllocator,
    common_krama_map: []const TypingDataMapItem,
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

pub fn getScriptTypingDataMap(gpa: Allocator, typing_script: Script) Error!ScriptTypingDataMap {
    var arena_state: std.heap.ArenaAllocator = .init(gpa);
    errdefer arena_state.deinit();
    const arena = arena_state.allocator();
    const lipi_data = loader.get();
    const data = lipi_data.get(typing_script);

    const common = try arena.alloc(BuildItem, data.krama_meta.len);
    for (data.krama_meta, common, 0..) |m, *o, i| {
        o.* = .{ .text = data.kramaTextOfIndex(i), .list_type = ListType.fromTag(m.kind) };
    }
    const customs = data.custom_script_chars_arr;
    const specific = try arena.alloc(BuildItem, customs.len());
    for (0..customs.len()) |i| {
        const c = customs.at(i);
        const kind = if (c.list_ref) |li| data.listMetaOf(li).kind else schema.ListKindTag.none;
        specific[i] = .{ .text = c.text, .list_type = ListType.fromTag(kind) };
    }

    const normal = lipi_data.get(.normal);
    const NormalKrama = struct { text: []const u8, index: usize };
    var normal_krama_index: std.ArrayList(NormalKrama) = .empty;
    for (0..normal.krama_meta.len) |i| {
        const t = normal.kramaTextOfIndex(i);
        if (t.len == 0) continue;
        if (for (normal_krama_index.items) |n| {
            if (std.mem.eql(u8, n.text, t)) break true;
        } else false) continue;
        try normal_krama_index.append(arena, .{ .text = t, .index = i });
    }
    const kramaIndexOfNormalText = struct {
        fn f(list: []const NormalKrama, text: []const u8) ?usize {
            for (list) |n| if (std.mem.eql(u8, n.text, text)) return n.index;
            return null;
        }
    }.f;

    var typing_map_texts: std.StringHashMapUnmanaged(void) = .empty;
    var multi_krama_keys: std.ArrayList(BuildItem) = .empty;

    const typing_map = data.typing_text_to_krama_map;
    for (0..typing_map.len()) |i| {
        const normal_text = typing_map.text(i);
        const entry = typing_map.entry(i);
        const krama_opt = typing_map.krama(i);
        try typing_map_texts.put(arena, normal_text, {});
        if (normal_text.len == 0) continue;

        if (entry.custom_back_ref < 0 and (krama_opt == null or krama_opt.?.len == 0)) {
            if (kramaIndexOfNormalText(normal_krama_index.items, normal_text)) |ki| {
                if (ki < common.len) try common[ki].mappings.append(arena, normal_text);
            }
            continue;
        }

        if (entry.custom_back_ref >= 0) {
            const bi: usize = @intCast(entry.custom_back_ref);
            if (bi < specific.len) try specific[bi].mappings.append(arena, normal_text);
        } else if (krama_opt) |krama| {
            if (krama.len == 1) {
                const ki = krama[0];
                if (ki >= 0 and @as(usize, @intCast(ki)) < common.len) {
                    try common[@intCast(ki)].mappings.append(arena, normal_text);
                }
            } else if (!entry.hasNext() and for (krama) |k| {
                if (k < 0) break false;
            } else true) {
                var text: std.ArrayList(u8) = .empty;
                for (krama) |k| {
                    if (data.kramaTextOrNull(k)) |kt| try text.appendSlice(arena, kt);
                }
                const last = krama[krama.len - 1];
                const list_type = ListType.fromTag(data.kramaKind(last));
                var mappings: std.ArrayList([]const u8) = .empty;
                try mappings.append(arena, normal_text);
                try multi_krama_keys.append(arena, .{ .text = text.items, .list_type = list_type, .mappings = mappings });
            }
        }
    }

    for (normal_krama_index.items) |n| {
        if (typing_map_texts.contains(n.text) or helpers.codepointCount(n.text) != 1) continue;
        if (n.index < common.len) try common[n.index].mappings.append(arena, n.text);
    }

    var all_common: std.ArrayList(BuildItem) = .empty;
    try all_common.appendSlice(arena, common);
    try all_common.appendSlice(arena, multi_krama_keys.items);

    const common_krama_map = try mergeDuplicateTextMappings(arena, all_common.items);
    const script_specific_krama_map = try mergeDuplicateTextMappings(arena, specific);
    return .{
        .arena = arena_state,
        .common_krama_map = common_krama_map,
        .script_specific_krama_map = script_specific_krama_map,
    };
}

// ---- tests ----

const testing = std.testing;

test "typing context" {
    const gpa = testing.allocator;
    const out = try emulateTyping(gpa, "namaste", .devanagari, .{});
    defer gpa.free(out);
    try testing.expectEqualStrings("नमस्ते", out);
}

test "checkpointed typing matches full re-transliteration on every keystroke" {
    const gpa = testing.allocator;
    const cases = [_]struct { script: Script, text: []const u8, opts: TypingContextOptions }{
        .{ .script = .devanagari, .text = "namaskAraH kAUM k.h kqq kc k0 x #x ka\u{0069}\u{0304} k\u{0068}\u{0323} shhaShTha", .opts = .{} },
        .{ .script = .devanagari, .text = "kakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakaka", .opts = .{ .include_inherent_vowel = true } },
        .{ .script = .telugu, .text = "namaskAraM shrIkRShNa 12345", .opts = .{ .use_native_numerals = false } },
        .{ .script = .brahmi, .text = "namaskAraH shaGkhaH k.A1 123", .opts = .{} },
        .{ .script = .iast, .text = "namaskAraH AUM logoM kRShNa shh chh aiI .L 123", .opts = .{} },
        .{ .script = .romanized, .text = "namaskAraH shh sh^ chh aiI .L 123", .opts = .{} },
    };

    for (cases) |tc| {
        var ctx_cp: TypingContext = .init(gpa, tc.script, tc.opts);
        defer ctx_cp.deinit();
        var ctx_full: TypingContext = .init(gpa, tc.script, tc.opts);
        defer ctx_full.deinit();

        var i: usize = 0;
        while (i < tc.text.len) {
            const d = helpers.decodeUnchecked(tc.text, i);
            i += d.len;
            // Force non-checkpointed path on `ctx_full` by resetting checkpoint before every key.
            ctx_full.checkpoint = .{};
            const d_cp = try ctx_cp.takeKeyInputChar(d.cp);
            const d_full = try ctx_full.takeKeyInputChar(d.cp);
            try testing.expectEqual(d_full.to_delete_chars_count, d_cp.to_delete_chars_count);
            try testing.expectEqualStrings(d_full.diff_add_text, d_cp.diff_add_text);
            try testing.expectEqual(d_full.context_length, d_cp.context_length);
            try testing.expectEqualStrings(ctx_full.curr_output.items, ctx_cp.curr_output.items);
        }
    }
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
    var ctx: TypingContext = .init(testing.allocator, .devanagari, .{});
    defer ctx.deinit();
    try ctx.curr_output.appendSlice(testing.allocator, "कक");
    try ctx.spare.appendSlice(testing.allocator, "कख");
    const prev = ctx.curr_output.items;
    const output = ctx.spare.items;
    var common = helpers.commonPrefixBytes(prev, output);
    while (common > 0 and common < prev.len and prev[common] & 0xC0 == 0x80) common -= 1;
    try testing.expectEqual("क".len, common);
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
        while (i < text.len) : (i += helpers.seqLen(text[i])) {
            const ch = helpers.decodeAt(text[i..]);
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
