//! Port of `transliterate/transliterate.rs`: the transliteration core, including four
//! zero-cursor streaming fast paths (`Brahmic -> Brahmic`, `Other -> Brahmic` [one-shot & typing],
//! `Brahmic -> Other`, and `Other -> Other` [one-shot & typing]) plus the generic cursor path for
//! custom rules and Tamil-Extended.

const std = @import("std");
const builtin = @import("builtin");
const Allocator = std.mem.Allocator;
const helpers = @import("helpers.zig");
const ctx_mod = @import("context.zig");
const Ctx = ctx_mod.Ctx;
const ContextMode = ctx_mod.ContextMode;
const custom_rules = @import("custom_rules.zig");
const matcher = @import("matcher.zig");
const schema = @import("../script_data/schema.zig");
const ScriptData = schema.ScriptData;
const ListMeta = schema.ListMeta;
const ListKindTag = schema.ListKindTag;
const KramaMeta = schema.KramaMeta;
const KramaKind = schema.KramaKind;
const CompactMapEntry = schema.CompactMapEntry;
const MapTable = schema.MapTable;
const Rule = schema.Rule;
const Script = @import("../scripts.zig").Script;
const CustomOptions = @import("../custom_options.zig").CustomOptions;
const Error = helpers.Error;
const FastOut = helpers.FastOut;
const PrevContextBuilder = helpers.PrevContextBuilder;

pub const TransliterationFnOptions = ctx_mod.TransliterationFnOptions;
pub const CoreError = Error || error{InvalidUtf8};

/// Checkpoint state saved by incremental typing right before the last (unsettled) token of
/// `curr_input`. Starting the next keystroke from this checkpoint is mathematically identical
/// to re-transliterating `curr_input` from byte 0 while reducing per-key work to O(1).
pub const TypingCheckpoint = struct {
    in_pos: usize = 0,
    out_len: usize = 0,
    prev_ctx: PrevContextBuilder = .{},
};

pub const CheckpointResult = struct {
    context_length: usize,
    next_in_pos: usize,
    tail_settled_len: usize,
    next_prev_ctx: PrevContextBuilder,
};

/// Working buffers of the generic core, reused between calls. Free with `deinit`.
pub const Scratch = struct {
    chars: std.ArrayList(helpers.CharEntry) = .empty,
    offsets: std.ArrayList(u32) = .empty,
    alias: std.ArrayList(u8) = .empty,
    alias_tmp: std.ArrayList(u8) = .empty,
    replace_in: custom_rules.ReplaceBuffers = .{},
    replace_out: custom_rules.ReplaceBuffers = .{},
    rules: std.ArrayList(Rule) = .empty,

    pub fn deinit(s: *Scratch, gpa: Allocator) void {
        s.chars.deinit(gpa);
        s.offsets.deinit(gpa);
        s.alias.deinit(gpa);
        s.alias_tmp.deinit(gpa);
        s.replace_in.deinit(gpa);
        s.replace_out.deinit(gpa);
        s.rules.deinit(gpa);
        s.* = undefined;
    }
};

// ---- generic cursor path steps ----

inline fn skipConsumedTaExtSuperscript(ctx: *Ctx, text_index: usize) bool {
    if (ctx.ta_ext_skip_index == -1 or @as(isize, @intCast(text_index)) < ctx.ta_ext_skip_index) return false;
    ctx.ta_ext_skip_index = -1;
    ctx.cursor.advance(1);
    return true;
}

fn emitSkipChar(ctx: *Ctx, ch: u21) Error!void {
    ctx.cursor.advance(1);
    if (ctx.mode != .none) {
        _ = try ctx.prevContextCleanup(" ", ListMeta.empty, false);
        ctx.prev_context.clear();
    }
    try ctx.result.emitChar(ch);
}

const digit_strs = [_][]const u8{ "0", "1", "2", "3", "4", "5", "6", "7", "8", "9" };

noinline fn emitAsciiDigit(ctx: *Ctx, ch: u21) Error!void {
    ctx.cursor.advance(1);
    if (ctx.mode != .none) {
        _ = try ctx.prevContextCleanup(digit_strs[ch - '0'], ListMeta.empty, false);
    }
    try ctx.result.emitChar(ch);
}

noinline fn emitPreservedCustomChar(ctx: *Ctx, ch: u21, text_index: usize) Error!bool {
    const from_script_data = ctx.from_script_data;
    const cs: helpers.CharStr = .init(ch);
    const custom_idx = from_script_data.customScriptCharIndexOfText(cs.slice()) orelse return false;
    if (matcher.onlyReadInLongerText(from_script_data, &ctx.cursor, text_index)) return false;
    const custom = from_script_data.custom_script_chars_arr.at(custom_idx);
    const list_meta = if (custom.list_ref) |i| from_script_data.listMetaOf(i) else ListMeta.empty;
    _ = try ctx.prevContextCleanup(custom.text, list_meta, false);

    const typing_map = from_script_data.typing_text_to_krama_map;
    const normal_text = blk: {
        const i = custom.back_ref orelse break :blk "";
        if (i < 0 or @as(usize, @intCast(i)) >= typing_map.len()) break :blk "";
        break :blk typing_map.text(@intCast(i));
    };
    try ctx.result.emit(normal_text);
    ctx.cursor.advance(helpers.codepointCount(custom.text));
    return true;
}

inline fn emitPassthroughChar(ctx: *Ctx, ch: u21, text_index: usize) Error!bool {
    if (helpers.isSkipChar(ch) and !(ch == '~' and ctx.tilde_is_text)) {
        try emitSkipChar(ctx, ch);
        return true;
    }
    if (ch >= '0' and ch <= '9' and !ctx.use_native_numerals) {
        try emitAsciiDigit(ctx, ch);
        return true;
    }
    return ctx.preserve_specific_chars and try emitPreservedCustomChar(ctx, ch, text_index);
}

fn sourceListMetaOfMatch(ctx: *const Ctx, fallback_list_ref: i16, krama: []const i16) ListMeta {
    const from_script_data = ctx.from_script_data;
    if (!ctx.use_typing_chars and fallback_list_ref >= 0) {
        const meta = from_script_data.listMetaOf(fallback_list_ref);
        if (meta.kind.isSome()) return meta;
    }
    if (krama.len == 0) return ListMeta.empty;
    if (ctx.is_from_tamil_ext) {
        var any_matra = false;
        var any_vyanjana = false;
        var any_none = false;
        for (krama) |k| {
            const kind = from_script_data.kramaKind(k);
            if (kind == .none) {
                any_none = true;
            } else {
                any_matra = any_matra or (kind == .matra);
                any_vyanjana = any_vyanjana or (kind == .vyanjana);
            }
        }
        if (any_matra and any_vyanjana) return ListMeta.anya;
        if (krama.len > 1 and any_none) return from_script_data.kramaListMeta(krama[krama.len - 1]);
    }
    return from_script_data.kramaListMeta(krama[0]);
}

inline fn updateContextForBrahmicTarget(ctx: *Ctx, matched_text: []const u8, entry: CompactMapEntry, krama: []const i16) Error!bool {
    const to_script_data = ctx.to_script_data;
    const item: ListMeta = if (entry.fallback_list_ref >= 0)
        to_script_data.listMetaOf(entry.fallback_list_ref)
    else if (krama.len > 0)
        to_script_data.kramaListMeta(krama[0])
    else
        ListMeta.empty;

    const typing_from_normal = ctx.typing_mode and ctx.from_script == .normal;
    const has_next = typing_from_normal and entry.hasNext();
    const item_text = ctx_mod.contextTextOfMatch(to_script_data, krama, matched_text, ctx.brahmic_halant);
    const emits_ta_ext_superscript_tail = typing_from_normal and ctx.is_to_tamil_ext and krama.len > 0 and blk: {
        const last = helpers.lastCodepoint(to_script_data.kramaTextOrEmpty(krama[krama.len - 1])) orelse break :blk false;
        break :blk helpers.isTaExtSuperscriptTail(last.cp);
    };
    return ctx.prevContextCleanupExt(item_text, item, has_next, emits_ta_ext_superscript_tail);
}

inline fn updateContextForMatch(ctx: *Ctx, matched_text: []const u8, entry: CompactMapEntry, krama: []const i16) Error!bool {
    return switch (ctx.mode) {
        .brahmic_to_other => {
            const item = sourceListMetaOfMatch(ctx, entry.fallback_list_ref, krama);
            const item_text = ctx_mod.contextTextOfMatch(ctx.from_script_data, krama, matched_text, ctx.brahmic_halant);
            return ctx.prevContextCleanup(item_text, item, false);
        },
        .other_to_brahmic => updateContextForBrahmicTarget(ctx, matched_text, entry, krama),
        .typing_to_other => ctx.prevContextCleanup(matched_text, ListMeta.empty, entry.hasNext()),
        .none => false,
    };
}

noinline fn emitKramaWithInMatchRules(ctx: *Ctx, krama: []const i16, match_start: usize) Error!void {
    const to_script_data = ctx.to_script_data;
    for (krama, 0..) |k, i| {
        if (k < 0) continue;
        const piece = to_script_data.kramaTextOrEmpty(k);
        try ctx.result.emit(piece);
        if (piece.len != 0 and i + 1 < krama.len) {
            const next_index: isize = @intCast(ctx.cursor.pos);
            try ctx.applyCustomTransRules(@intCast(match_start), next_index, krama[0 .. i + 1], krama[i + 1]);
        }
    }
}

inline fn emitMatchKrama(ctx: *Ctx, matched_text: []const u8, entry: CompactMapEntry, krama: []const i16, match_start: usize) Error!void {
    const to_script_data = ctx.to_script_data;
    const result_concat_status = try updateContextForMatch(ctx, matched_text, entry, krama);
    if (!result_concat_status) {
        const to_halant = to_script_data.halant();
        if (to_halant != null and ctx.resultEndsWithTaExtSuperscript()) {
            try ctx.emitKramaAfterTaExtSuperscript(krama, to_halant.?);
        } else if (ctx.has_in_match_rules and krama.len > 1) {
            try emitKramaWithInMatchRules(ctx, krama, match_start);
        } else {
            try helpers.emitKramaPieces(&ctx.result, to_script_data, krama);
        }
    }
    if (ctx.custom_rules.len != 0) {
        const next_index: isize = @intCast(ctx.cursor.pos);
        try ctx.applyCustomTransRules(@intCast(match_start), next_index, krama, null);
    }
}

noinline fn emitPrefixOnlyMatch(ctx: *Ctx, matched_text: []const u8, has_next: bool) Error!void {
    if (ctx.typing_mode) {
        _ = try ctx.prevContextCleanup(matched_text, ListMeta.empty, has_next);
    } else if (ctx.mode != .none) {
        _ = try ctx.prevContextCleanup(matched_text, ListMeta.empty, false);
        ctx.prev_context.clear();
    }
    try ctx.result.emit(matched_text);
}

inline fn emitMatch(ctx: *Ctx, match_index: usize, superscript_detached: bool) Error!bool {
    const to_script_data = ctx.to_script_data;
    const map_table = ctx.text_to_krama_map;
    const entry = map_table.entry(match_index);
    const matched_text = map_table.text(match_index);
    const match_start = ctx.cursor.pos;
    const matched_char_count: usize = entry.charLen();
    const krama_opt = map_table.krama(match_index);
    const matched_len_units = matched_char_count -
        ctx.taExtUnconsumedSuperscriptUnits(superscript_detached, matched_text, matched_char_count, krama_opt);
    ctx.cursor.advance(matched_len_units);

    if (ctx.use_typing_chars and entry.custom_back_ref >= 0 and
        @as(usize, @intCast(entry.custom_back_ref)) < to_script_data.custom_script_chars_arr.len())
    {
        const custom_item = to_script_data.custom_script_chars_arr.at(@intCast(entry.custom_back_ref));
        const list_meta = if (custom_item.list_ref) |li| to_script_data.listMetaOf(li) else ListMeta.empty;
        _ = try ctx.prevContextCleanup(matched_text, list_meta, entry.hasNext());
        try ctx.result.emit(custom_item.text);
        return true;
    }

    switch (entry.krama_kind) {
        .has_output => {
            try emitMatchKrama(ctx, matched_text, entry, krama_opt orelse &.{}, match_start);
            return true;
        },
        .prefix_only => {
            try emitPrefixOnlyMatch(ctx, matched_text, entry.hasNext());
            return true;
        },
        .none => return false,
    }
}

noinline fn emitUnknownChar(ctx: *Ctx, text: []const u8) Error!void {
    if (ctx.mode == .brahmic_to_other and (helpers.charEqStr(helpers.zwj, text) or helpers.charEqStr(helpers.zwnj, text))) return;
    if (ctx.mode != .none) {
        _ = try ctx.prevContextCleanup(text, ListMeta.empty, false);
        ctx.prev_context.clear();
    }
    try ctx.result.emit(text);
}

inline fn updateContextForKramaChar(ctx: *Ctx, text: []const u8, index: usize, has_next: bool) Error!bool {
    switch (ctx.mode) {
        .brahmic_to_other => return ctx.prevContextCleanup(text, ctx.from_script_data.kramaListMetaOfIndex(index), false),
        .other_to_brahmic => return ctx.prevContextCleanup(text, ctx.to_script_data.kramaListMetaOfIndex(index), false),
        .typing_to_other => {
            _ = try ctx.prevContextCleanup(text, ListMeta.empty, has_next);
            return false;
        },
        .none => return false,
    }
}

inline fn emitKramaChar(ctx: *Ctx, ch: u21, match_index: ?usize) Error!void {
    const from_script_data = ctx.from_script_data;
    const to_script_data = ctx.to_script_data;
    const map_table = ctx.text_to_krama_map;
    const char_to_search: []const u8 = if (match_index) |i|
        map_table.text(i)
    else
        ctx.cursor.peekAtStr(ctx.cursor.pos -| 1) orelse "";

    const idx: ?usize = if (match_index) |i| blk: {
        const e = map_table.entry(i);
        if (e.krama_kind == .none) {
            break :blk if (e.fallback_krama_idx >= 0) @intCast(e.fallback_krama_idx) else null;
        }
        break :blk from_script_data.kramaIndexOfText(char_to_search);
    } else from_script_data.kramaIndexOfChar(ch);

    const index = idx orelse return emitUnknownChar(ctx, char_to_search);
    const has_next = if (match_index) |i| map_table.entry(i).hasNext() else false;
    const result_concat_status = try updateContextForKramaChar(ctx, char_to_search, index, has_next);
    if (!result_concat_status) {
        const to_halant = to_script_data.halant();
        if (to_halant != null and ctx.resultEndsWithTaExtSuperscript()) {
            try ctx.emitPieceAfterTaExtSuperscript(index, to_halant.?);
        } else {
            try ctx.result.emit(to_script_data.kramaTextOfIndex(index));
        }
    }
    if (ctx.custom_rules.len != 0) {
        const next_index: isize = @intCast(ctx.cursor.pos);
        const k: i16 = @intCast(index);
        try ctx.applyCustomTransRules(next_index - 1, next_index, &.{k}, null);
    }
}

// ---- zero-cursor streaming fast paths ----

noinline fn signHasBaseStr(script_data: *const ScriptData, text: []const u8, byte_pos: usize) bool {
    @branchHint(.cold);
    var prefix = text[0..byte_pos];
    while (helpers.lastCodepoint(prefix)) |last| {
        if (helpers.isVedicSvaraTail(last.cp)) {
            prefix = prefix[0 .. prefix.len - last.len];
        } else break;
    }
    const prev = helpers.lastCodepoint(prefix) orelse return false;
    const krama_index: ?usize = script_data.kramaIndexOfChar(prev.cp) orelse blk: {
        const prev_start = prefix.len - prev.len;
        const prev2 = helpers.lastCodepoint(prefix[0..prev_start]) orelse break :blk null;
        const start = prev_start - prev2.len;
        const map_index = script_data.textToKramaMapIndex(prefix[start..], false) orelse break :blk null;
        const krama = script_data.text_to_krama_map.krama(map_index) orelse break :blk null;
        if (krama.len == 0 or krama[krama.len - 1] < 0) break :blk null;
        break :blk @intCast(krama[krama.len - 1]);
    };
    const kind = script_data.kramaListMetaOfIndex(krama_index orelse return false).kind;
    return kind == .vyanjana or kind == .svara or kind == .matra;
}

noinline fn nfdSplitBeforeMarkedLetterStr(
    lookup_data: *const ScriptData,
    text_to_krama_map: MapTable,
    use_typing_map: bool,
    match_index: usize,
    matched_text: []const u8,
    mark: u21,
) ?usize {
    @branchHint(.cold);
    if (!helpers.isLatinCombiningMark(mark) or text_to_krama_map.nextContains(match_index, mark)) return null;
    const last = helpers.lastCodepoint(matched_text) orelse return null;
    const head = matched_text[0 .. matched_text.len - last.len];
    const head_index = lookup_data.textToKramaMapIndex(head, use_typing_map) orelse return null;
    if (!helpers.isFullyReadKrama(text_to_krama_map.krama(head_index))) return null;
    var buf: helpers.SmallText = .{};
    buf.appendChar(last.cp);
    buf.appendChar(mark);
    _ = lookup_data.textToKramaMapIndex(buf.get().?, use_typing_map) orelse return null;
    return head_index;
}

noinline fn splitOmInsideWordStr(
    lookup_data: *const ScriptData,
    text_to_krama_map: MapTable,
    use_typing_map: bool,
    match_index: usize,
    text: []const u8,
    byte_pos: usize,
) ?usize {
    @branchHint(.cold);
    if (byte_pos == 0) return null;
    const prev = helpers.lastCodepoint(text[0..byte_pos]) orelse return null;
    if (!helpers.isWordChar(prev.cp)) return null;
    const matched_text = text_to_krama_map.text(match_index);
    var end = matched_text.len;
    while (end > 0) {
        end -= 1;
        while (end > 0 and (matched_text[end] & 0xC0) == 0x80) end -= 1;
        if (end == 0) break;
        if (lookup_data.textToKramaMapIndex(matched_text[0..end], use_typing_map)) |index| {
            if (helpers.isFullyReadKrama(text_to_krama_map.krama(index))) return index;
        }
    }
    return null;
}

inline fn initFastOut(gpa: Allocator, out: *std.ArrayList(u8), stack_buf: ?[]u8, cap: usize) Error!FastOut {
    if (stack_buf) |sb| {
        if (cap <= sb.len) return FastOut.initStack(gpa, out, sb);
        out.* = .empty;
    }
    return FastOut.init(gpa, out, cap);
}

/// Fast path 1: plain Brahmic -> Brahmic transliteration.
pub noinline fn transliterateBrahmicToBrahmicFast(
    gpa: Allocator,
    out: *std.ArrayList(u8),
    stack_buf: ?[]u8,
    text: []const u8,
    from_script_data: *const ScriptData,
    to_script_data: *const ScriptData,
    use_native_numerals: bool,
) CoreError!usize {
    const cap = text.len +| (text.len >> 1) +| 16;
    var fo: FastOut = try initFastOut(gpa, out, stack_buf, cap);
    errdefer fo.finish();

    const from_combined = &from_script_data.combined_char_lookup;
    const from_map = from_script_data.text_to_krama_map;
    const from_compact = from_script_data.compact_map;
    const from_overflow = from_script_data.overflow_transitions;
    const dead_consonant_sign_index = from_script_data.dead_consonant_sign_index;
    const to_blob = to_script_data.krama_text_blob.ptr;
    const to_meta = to_script_data.krama_meta;

    const len = text.len;
    var byte_pos: usize = 0;
    while (byte_pos < len) {
        const d = try helpers.decodeCheckedBrahmic(text, byte_pos);
        const ch = d.cp;
        const ch_len: usize = d.len;

        if (!use_native_numerals) {
            @branchHint(.unlikely);
            if (ch >= '0' and ch <= '9') {
                try fo.pushByte(@intCast(ch));
                byte_pos += 1;
                continue;
            }
        }

        const raw = from_combined.getRawBrahmic(ch);
        if (raw >= schema.direct_krama_flag) {
            @branchHint(.likely);
            if (raw < schema.skip_char_tag) {
                @branchHint(.likely);
                const krama_idx: usize = raw & ~schema.direct_krama_flag;
                if (krama_idx < to_meta.len) {
                    try fo.pushKramaMeta(to_blob, to_meta[krama_idx]);
                }
            } else if (raw == schema.skip_char_tag) {
                try fo.pushByte(@intCast(ch));
            } else {
                try fo.pushStrSmall(text[byte_pos..][0..ch_len]);
            }
            byte_pos += ch_len;
            continue;
        }

        var match_index: usize = raw;
        var scan_pos = byte_pos + ch_len;
        var entry: *const CompactMapEntry = &from_compact[match_index];
        while (entry.hasTransitions() and scan_pos < len) {
            const nd = try helpers.decodeCheckedBrahmic(text, scan_pos);
            if (entry.nextTarget(nd.cp, from_overflow)) |next_idx| {
                match_index = next_idx;
                scan_pos += nd.len;
                entry = &from_compact[match_index];
            } else break;
        }

        if (dead_consonant_sign_index == match_index and !signHasBaseStr(from_script_data, text, byte_pos)) {
            if (from_script_data.kramaIndexOfChar(ch)) |krama_idx| {
                try fo.pushKramaIndex(to_script_data, krama_idx);
            } else {
                try fo.pushStrSmall(text[byte_pos..][0..ch_len]);
            }
            byte_pos += ch_len;
            continue;
        }

        byte_pos = scan_pos;
        if (entry.single_krama >= 0) {
            const k: usize = @intCast(entry.single_krama);
            if (k < to_meta.len) try fo.pushKramaMeta(to_blob, to_meta[k]);
        } else {
            const matched_text = from_map.text(match_index);
            switch (entry.krama_kind) {
                .has_output => {
                    if (from_map.krama(match_index)) |krama| {
                        for (krama) |k| {
                            if (k >= 0) try fo.pushKramaIndex(to_script_data, @intCast(k));
                        }
                    }
                },
                .prefix_only => try fo.pushStrSmall(matched_text),
                .none => {
                    if (entry.fallback_krama_idx >= 0) {
                        try fo.pushKramaIndex(to_script_data, @intCast(entry.fallback_krama_idx));
                    } else {
                        try fo.pushStrSmall(matched_text);
                    }
                },
            }
        }
    }

    fo.finish();
    return 0;
}

inline fn otherToBrahmicCleanup(
    comptime typing_mode: bool,
    comptime default_opts: bool,
    prev_context: *PrevContextBuilder,
    fo: *FastOut,
    to_script_data: *const ScriptData,
    halant: []const u8,
    include_inherent_vowel: bool,
    item_text: ?[]const u8,
    item_meta: ListMeta,
    item_is_halant: bool,
    item_is_nuqta: bool,
    has_next: bool,
) Error!bool {
    if (item_meta.kind == .anya) prev_context.clearIfVyanjanaMatra();
    const prev_is_vyanjana = prev_context.lastIsVyanjana();
    var written = false;
    if (prev_is_vyanjana and (item_meta.kind == .matra or item_meta.kind == .svara)) {
        if (item_meta.kind == .svara) {
            if (item_meta.matra_krama_idx >= 0) {
                try fo.pushKramaIndex(to_script_data, @intCast(item_meta.matra_krama_idx));
            }
        } else if (item_text) |t| {
            try fo.pushStrSmall(t);
        }
        written = true;
    } else if (default_opts) {
        if (prev_is_vyanjana and item_meta.kind != .matra and !item_is_halant) {
            try fo.pushStrSmall(halant);
        }
    } else if ((!include_inherent_vowel and prev_is_vyanjana and item_meta.kind != .matra and !item_is_halant) or
        (include_inherent_vowel and item_meta.kind == .vyanjana and prev_context.endsWithVyanjana()))
    {
        try fo.pushStrSmall(halant);
    }

    if (typing_mode) {
        if (!has_next and item_meta.kind != .vyanjana) {
            prev_context.clear();
        } else {
            prev_context.push(item_text, item_meta.kind, item_is_nuqta);
        }
    } else {
        prev_context.push(item_text, item_meta.kind, item_is_nuqta);
    }
    return written;
}

/// Fast path 2: plain Other -> Brahmic transliteration, comptime-specialized for one-shot vs
/// typing mode, checked vs trusted UTF-8, default options (`use_native_numerals=true,
/// include_inherent_vowel=false`), and optional incremental checkpointing.
pub noinline fn transliterateOtherToBrahmicFast(
    comptime typing_mode: bool,
    comptime trusted_utf8: bool,
    comptime track_checkpoint: bool,
    comptime default_opts: bool,
    gpa: Allocator,
    out: *std.ArrayList(u8),
    stack_buf: ?[]u8,
    text: []const u8,
    start_pos: usize,
    start_prev_ctx: PrevContextBuilder,
    from_script_data: *const ScriptData,
    to_script_data: *const ScriptData,
    halant: []const u8,
    nuqta: ?[]const u8,
    use_native_numerals: bool,
    include_inherent_vowel: bool,
) CoreError!CheckpointResult {
    const tail_len = text.len - start_pos;
    const cap = tail_len *| 3 +| 16;
    var fo: FastOut = try initFastOut(gpa, out, stack_buf, cap);
    errdefer fo.finish();

    const lookup_data = if (typing_mode) to_script_data else from_script_data;
    const combined = if (typing_mode) &to_script_data.typing_combined_char_lookup else &from_script_data.combined_char_lookup;
    const compact_map = if (typing_mode) to_script_data.compact_typing_map else from_script_data.compact_map;
    const overflow = lookup_data.overflow_transitions;
    const text_to_krama_map = if (typing_mode) to_script_data.typing_text_to_krama_map else from_script_data.text_to_krama_map;
    const to_blob = to_script_data.krama_text_blob.ptr;
    const to_meta = to_script_data.krama_meta;

    var prev_context: PrevContextBuilder = start_prev_ctx;
    var cp_in_pos: usize = start_pos;
    var cp_tail_len: usize = 0;
    var cp_prev_ctx: PrevContextBuilder = start_prev_ctx;

    const len = text.len;
    var byte_pos: usize = start_pos;

    while (byte_pos < len) {
        if (comptime track_checkpoint) {
            cp_in_pos = byte_pos;
            cp_tail_len = fo.len;
            cp_prev_ctx = prev_context;
        }

        const d = try helpers.decodeFastAscii(trusted_utf8, text, byte_pos);
        const ch = d.cp;
        const ch_len: usize = d.len;

        if (!default_opts and !use_native_numerals and ch >= '0' and ch <= '9') {
            _ = try otherToBrahmicCleanup(typing_mode, default_opts, &prev_context, &fo, to_script_data, halant, include_inherent_vowel, digit_strs[ch - '0'], ListMeta.empty, false, false, false);
            try fo.pushByte(@intCast(ch));
            byte_pos += 1;
            continue;
        }

        const raw = combined.getRawAscii(ch);
        if (raw >= schema.direct_krama_flag) {
            if (raw < schema.skip_char_tag) {
                const ch_slice = text[byte_pos..][0..ch_len];
                byte_pos += ch_len;
                const krama_idx: usize = raw & ~schema.direct_krama_flag;
                const km = if (krama_idx < to_meta.len) to_meta[krama_idx] else KramaMeta.empty;
                const is_halant = ch_len > 1 and schema.eqlStr(ch_slice, halant);
                const is_nuqta = ch_len > 1 and nuqta != null and schema.eqlStr(ch_slice, nuqta.?);
                if (!try otherToBrahmicCleanup(typing_mode, default_opts, &prev_context, &fo, to_script_data, halant, include_inherent_vowel, ch_slice, km.listMeta(), is_halant, is_nuqta, false)) {
                    try fo.pushKramaMeta(to_blob, km);
                }
            } else if (raw == schema.skip_char_tag) {
                _ = try otherToBrahmicCleanup(typing_mode, default_opts, &prev_context, &fo, to_script_data, halant, include_inherent_vowel, " ", ListMeta.empty, false, false, false);
                prev_context.clear();
                try fo.pushByte(@intCast(ch));
                byte_pos += 1;
            } else {
                const ch_slice = text[byte_pos..][0..ch_len];
                byte_pos += ch_len;
                const is_halant = ch_len > 1 and schema.eqlStr(ch_slice, halant);
                const is_nuqta = ch_len > 1 and nuqta != null and schema.eqlStr(ch_slice, nuqta.?);
                _ = try otherToBrahmicCleanup(typing_mode, default_opts, &prev_context, &fo, to_script_data, halant, include_inherent_vowel, ch_slice, ListMeta.empty, is_halant, is_nuqta, false);
                prev_context.clear();
                try fo.pushStrSmall(ch_slice);
            }
            continue;
        }

        // Step 1 compact 24-byte trie walk (pointer avoids 24-byte value copies)
        var match_index: usize = raw;
        var entry: *const CompactMapEntry = &compact_map[match_index];
        var scan_pos = byte_pos + ch_len;
        if (entry.hasTransitions() and scan_pos < len) {
            const check_vowel_retraction = prev_context.endsWithVyanjana();
            var last_valid_vowel_idx: usize = 0;
            var last_valid_vowel_end: usize = 0;
            var has_valid_vowel = false;

            while (true) {
                const has_trans = entry.hasTransitions();
                if (check_vowel_retraction and (has_valid_vowel or has_trans)) {
                    if (entry.single_krama >= 0) {
                        const kind = to_script_data.kramaKind(entry.single_krama);
                        if (kind == .svara or kind == .matra) {
                            last_valid_vowel_idx = match_index;
                            last_valid_vowel_end = scan_pos;
                            has_valid_vowel = true;
                        } else if (has_valid_vowel) {
                            match_index = last_valid_vowel_idx;
                            scan_pos = last_valid_vowel_end;
                            entry = &compact_map[match_index];
                            break;
                        }
                    } else if (has_valid_vowel) {
                        if (text_to_krama_map.krama(match_index)) |krama| {
                            if (krama.len > 0 and krama[0] >= 0) {
                                match_index = last_valid_vowel_idx;
                                scan_pos = last_valid_vowel_end;
                                entry = &compact_map[match_index];
                                break;
                            }
                        }
                    }
                }

                if (scan_pos < len) {
                    const is_multi = scan_pos > byte_pos + ch_len;
                    if (has_trans or is_multi) {
                        const nd = try helpers.decodeFastAscii(trusted_utf8, text, scan_pos);
                        if (has_trans) {
                            if (entry.nextTarget(nd.cp, overflow)) |next_idx| {
                                match_index = next_idx;
                                scan_pos += nd.len;
                                entry = &compact_map[match_index];
                                continue;
                            }
                        }
                        if (is_multi and helpers.isLatinCombiningMark(nd.cp)) {
                            if (nfdSplitBeforeMarkedLetterStr(lookup_data, text_to_krama_map, typing_mode, match_index, text[byte_pos..scan_pos], nd.cp)) |head_index| {
                                match_index = head_index;
                                scan_pos = byte_pos + text_to_krama_map.text(head_index).len;
                                entry = &compact_map[match_index];
                            }
                        }
                    }
                }
                break;
            }
        }

        const match_slice = text[byte_pos..scan_pos];
        byte_pos = scan_pos;

        if (typing_mode and entry.custom_back_ref >= 0 and
            @as(usize, @intCast(entry.custom_back_ref)) < to_script_data.custom_script_chars_arr.len())
        {
            const custom_item = to_script_data.custom_script_chars_arr.at(@intCast(entry.custom_back_ref));
            const list_meta = if (custom_item.list_ref) |li| to_script_data.listMetaOf(li) else ListMeta.empty;
            const is_halant = schema.eqlStr(match_slice, halant);
            const is_nuqta = nuqta != null and schema.eqlStr(match_slice, nuqta.?);
            _ = try otherToBrahmicCleanup(typing_mode, default_opts, &prev_context, &fo, to_script_data, halant, include_inherent_vowel, match_slice, list_meta, is_halant, is_nuqta, entry.hasNext());
            try fo.pushStrSmall(custom_item.text);
            continue;
        }

        if (entry.single_krama >= 0) {
            @branchHint(.likely);
            const k: usize = @intCast(entry.single_krama);
            const km = if (k < to_meta.len) to_meta[k] else KramaMeta.empty;
            const meta = if (entry.fallback_list_ref >= 0) to_script_data.listMetaOf(entry.fallback_list_ref) else km.listMeta();
            const is_halant = (km.flags & schema.krama_flag_halant) != 0;
            if (!try otherToBrahmicCleanup(typing_mode, default_opts, &prev_context, &fo, to_script_data, halant, include_inherent_vowel, match_slice, meta, is_halant, false, entry.hasNext())) {
                try fo.pushKramaMeta(to_blob, km);
            }
            continue;
        }

        switch (entry.krama_kind) {
            .has_output => {
                const krama = text_to_krama_map.krama(match_index) orelse &.{};
                const meta = if (entry.fallback_list_ref >= 0)
                    to_script_data.listMetaOf(entry.fallback_list_ref)
                else if (krama.len > 0)
                    to_script_data.kramaListMeta(krama[0])
                else
                    ListMeta.empty;
                const is_halant = krama.len == 1 and to_script_data.kramaIsHalant(krama[0]);
                if (!try otherToBrahmicCleanup(typing_mode, default_opts, &prev_context, &fo, to_script_data, halant, include_inherent_vowel, match_slice, meta, is_halant, false, entry.hasNext())) {
                    for (krama) |k| {
                        if (k >= 0) try fo.pushKramaIndex(to_script_data, @intCast(k));
                    }
                }
            },
            .prefix_only => {
                if (typing_mode) {
                    _ = try otherToBrahmicCleanup(typing_mode, default_opts, &prev_context, &fo, to_script_data, halant, include_inherent_vowel, match_slice, ListMeta.empty, false, false, entry.hasNext());
                } else {
                    _ = try otherToBrahmicCleanup(typing_mode, default_opts, &prev_context, &fo, to_script_data, halant, include_inherent_vowel, match_slice, ListMeta.empty, false, false, false);
                    prev_context.clear();
                }
                try fo.pushStrSmall(match_slice);
            },
            .none => {
                if (entry.fallback_krama_idx >= 0) {
                    const k: usize = @intCast(entry.fallback_krama_idx);
                    const km = if (k < to_meta.len) to_meta[k] else KramaMeta.empty;
                    if (!try otherToBrahmicCleanup(typing_mode, default_opts, &prev_context, &fo, to_script_data, halant, include_inherent_vowel, match_slice, km.listMeta(), false, false, false)) {
                        try fo.pushKramaMeta(to_blob, km);
                    }
                } else {
                    _ = try otherToBrahmicCleanup(typing_mode, default_opts, &prev_context, &fo, to_script_data, halant, include_inherent_vowel, match_slice, ListMeta.empty, false, false, false);
                    prev_context.clear();
                    try fo.pushStrSmall(match_slice);
                }
            },
        }
    }

    prev_context.clearIfVyanjanaMatra();
    if ((default_opts or !include_inherent_vowel) and prev_context.lastIsVyanjana()) {
        try fo.pushStrSmall(halant);
    }

    fo.finish();
    return .{
        .context_length = prev_context.length(),
        .next_in_pos = cp_in_pos,
        .tail_settled_len = cp_tail_len,
        .next_prev_ctx = cp_prev_ctx,
    };
}

inline fn brahmicToOtherCleanup(
    prev_context: *PrevContextBuilder,
    fo: *FastOut,
    schwa_character: []const u8,
    item_text: ?[]const u8,
    item_kind: ListKindTag,
    item_is_halant: bool,
    item_is_nuqta: bool,
) Error!void {
    if (item_kind == .anya) prev_context.clearIfVyanjanaMatra();
    if (item_kind != .matra and prev_context.endsWithVyanjana() and !item_is_halant and !item_is_nuqta) {
        try fo.pushStrSmall(schwa_character);
    }
    prev_context.push(item_text, item_kind, item_is_nuqta);
}

/// Fast path 3: plain Brahmic -> Other transliteration.
pub noinline fn transliterateBrahmicToOtherFast(
    gpa: Allocator,
    out: *std.ArrayList(u8),
    stack_buf: ?[]u8,
    text: []const u8,
    from_script_data: *const ScriptData,
    to_script_data: *const ScriptData,
    halant: []const u8,
    nuqta: ?[]const u8,
    schwa_character: []const u8,
    use_native_numerals: bool,
) CoreError!usize {
    const cap = text.len +| 16;
    var fo: FastOut = try initFastOut(gpa, out, stack_buf, cap);
    errdefer fo.finish();

    const from_combined = &from_script_data.combined_char_lookup;
    const from_map = from_script_data.text_to_krama_map;
    const from_compact = from_script_data.compact_map;
    const from_overflow = from_script_data.overflow_transitions;
    const from_meta = from_script_data.krama_meta;
    const to_blob = to_script_data.krama_text_blob.ptr;
    const to_meta = to_script_data.krama_meta;
    const dead_consonant_sign_index = from_script_data.dead_consonant_sign_index;

    var prev_context: PrevContextBuilder = .{};
    const len = text.len;
    var byte_pos: usize = 0;

    while (byte_pos < len) {
        const d = try helpers.decodeCheckedBrahmic(text, byte_pos);
        const ch = d.cp;
        const ch_len: usize = d.len;

        if (!use_native_numerals and ch >= '0' and ch <= '9') {
            try brahmicToOtherCleanup(&prev_context, &fo, schwa_character, digit_strs[ch - '0'], .none, false, false);
            try fo.pushByte(@intCast(ch));
            byte_pos += 1;
            continue;
        }

        const raw = from_combined.getRawBrahmic(ch);
        if (raw >= schema.direct_krama_flag) {
            @branchHint(.likely);
            if (raw < schema.skip_char_tag) {
                @branchHint(.likely);
                const ch_slice = text[byte_pos..][0..ch_len];
                byte_pos += ch_len;
                const krama_idx: usize = raw & ~schema.direct_krama_flag;
                const fm = if (krama_idx < from_meta.len) from_meta[krama_idx] else KramaMeta.empty;
                try brahmicToOtherCleanup(&prev_context, &fo, schwa_character, ch_slice, fm.kind, (fm.flags & schema.krama_flag_halant) != 0, (fm.flags & schema.krama_flag_nuqta) != 0);
                if (krama_idx < to_meta.len) {
                    try fo.pushKramaMeta(to_blob, to_meta[krama_idx]);
                }
            } else if (raw == schema.skip_char_tag) {
                try brahmicToOtherCleanup(&prev_context, &fo, schwa_character, " ", .none, false, false);
                prev_context.clear();
                try fo.pushByte(@intCast(ch));
                byte_pos += 1;
            } else {
                const ch_slice = text[byte_pos..][0..ch_len];
                byte_pos += ch_len;
                if (ch != helpers.zwj and ch != helpers.zwnj) {
                    try brahmicToOtherCleanup(&prev_context, &fo, schwa_character, ch_slice, .none, schema.eqlStr(ch_slice, halant), nuqta != null and schema.eqlStr(ch_slice, nuqta.?));
                    prev_context.clear();
                    try fo.pushStrSmall(ch_slice);
                }
            }
            continue;
        }

        var match_index: usize = raw;
        var scan_pos = byte_pos + ch_len;
        var entry: *const CompactMapEntry = &from_compact[match_index];
        while (entry.hasTransitions() and scan_pos < len) {
            const nd = try helpers.decodeCheckedBrahmic(text, scan_pos);
            if (entry.nextTarget(nd.cp, from_overflow)) |next_idx| {
                match_index = next_idx;
                scan_pos += nd.len;
                entry = &from_compact[match_index];
            } else break;
        }

        if (dead_consonant_sign_index == match_index and !signHasBaseStr(from_script_data, text, byte_pos)) {
            const ch_slice = text[byte_pos..][0..ch_len];
            byte_pos += ch_len;
            if (from_script_data.kramaIndexOfChar(ch)) |krama_idx| {
                const fm = if (krama_idx < from_meta.len) from_meta[krama_idx] else KramaMeta.empty;
                try brahmicToOtherCleanup(&prev_context, &fo, schwa_character, ch_slice, fm.kind, (fm.flags & schema.krama_flag_halant) != 0, (fm.flags & schema.krama_flag_nuqta) != 0);
                try fo.pushKramaIndex(to_script_data, krama_idx);
            } else if (ch != helpers.zwj and ch != helpers.zwnj) {
                try brahmicToOtherCleanup(&prev_context, &fo, schwa_character, ch_slice, .none, schema.eqlStr(ch_slice, halant), nuqta != null and schema.eqlStr(ch_slice, nuqta.?));
                prev_context.clear();
                try fo.pushStrSmall(ch_slice);
            }
            continue;
        }

        byte_pos = scan_pos;
        const matched_text = from_map.text(match_index);
        if (entry.single_krama >= 0) {
            const k: usize = @intCast(entry.single_krama);
            const fm = if (k < from_meta.len) from_meta[k] else KramaMeta.empty;
            const fb_kind = if (entry.fallback_list_ref >= 0) from_script_data.listMetaOf(entry.fallback_list_ref).kind else ListKindTag.none;
            const kind = if (fb_kind.isSome()) fb_kind else fm.kind;
            const is_halant = (fm.flags & schema.krama_flag_halant) != 0 or schema.eqlStr(matched_text, halant);
            const is_nuqta = (fm.flags & schema.krama_flag_nuqta) != 0 or (nuqta != null and schema.eqlStr(matched_text, nuqta.?));
            try brahmicToOtherCleanup(&prev_context, &fo, schwa_character, if (is_halant) halant else matched_text, kind, is_halant, is_nuqta);
            if (k < to_meta.len) try fo.pushKramaMeta(to_blob, to_meta[k]);
            continue;
        }

        switch (entry.krama_kind) {
            .has_output => {
                const krama = from_map.krama(match_index) orelse &.{};
                const fb_kind = if (entry.fallback_list_ref >= 0) from_script_data.listMetaOf(entry.fallback_list_ref).kind else ListKindTag.none;
                const kind = if (fb_kind.isSome()) fb_kind else if (krama.len > 0) from_script_data.kramaKind(krama[0]) else ListKindTag.none;
                const is_halant = (krama.len == 1 and from_script_data.kramaIsHalant(krama[0])) or schema.eqlStr(matched_text, halant);
                const is_nuqta = nuqta != null and schema.eqlStr(matched_text, nuqta.?);
                try brahmicToOtherCleanup(&prev_context, &fo, schwa_character, if (is_halant) halant else matched_text, kind, is_halant, is_nuqta);
                for (krama) |k| {
                    if (k >= 0) try fo.pushKramaIndex(to_script_data, @intCast(k));
                }
            },
            .prefix_only => {
                try brahmicToOtherCleanup(&prev_context, &fo, schwa_character, matched_text, .none, schema.eqlStr(matched_text, halant), nuqta != null and schema.eqlStr(matched_text, nuqta.?));
                prev_context.clear();
                try fo.pushStrSmall(matched_text);
            },
            .none => {
                if (entry.fallback_krama_idx >= 0) {
                    const krama_idx: usize = @intCast(entry.fallback_krama_idx);
                    const fm = if (krama_idx < from_meta.len) from_meta[krama_idx] else KramaMeta.empty;
                    try brahmicToOtherCleanup(&prev_context, &fo, schwa_character, matched_text, fm.kind, (fm.flags & schema.krama_flag_halant) != 0, (fm.flags & schema.krama_flag_nuqta) != 0);
                    try fo.pushKramaIndex(to_script_data, krama_idx);
                } else if (!helpers.charEqStr(helpers.zwj, matched_text) and !helpers.charEqStr(helpers.zwnj, matched_text)) {
                    try brahmicToOtherCleanup(&prev_context, &fo, schwa_character, matched_text, .none, schema.eqlStr(matched_text, halant), nuqta != null and schema.eqlStr(matched_text, nuqta.?));
                    prev_context.clear();
                    try fo.pushStrSmall(matched_text);
                }
            },
        }
    }

    prev_context.clearIfVyanjanaMatra();
    if (prev_context.endsWithVyanjana()) {
        try fo.pushStrSmall(schwa_character);
    }

    fo.finish();
    return prev_context.length();
}

/// Fast path 4 (Zig-exclusive): plain Other -> Other transliteration (standard schemes
/// IAST/ITRANS/HK/SLP1/Romanized/Normal) AND `TypingToOther` (`Normal -> Romanized/IAST/...`).
/// Supports incremental checkpointing in typing mode.
pub noinline fn transliterateOtherToOtherFast(
    comptime typing_mode: bool,
    comptime trusted_utf8: bool,
    comptime track_checkpoint: bool,
    gpa: Allocator,
    out: *std.ArrayList(u8),
    stack_buf: ?[]u8,
    text: []const u8,
    start_pos: usize,
    start_prev_ctx: PrevContextBuilder,
    from_script_data: *const ScriptData,
    to_script_data: *const ScriptData,
    use_native_numerals: bool,
    om_only_at_word_start: bool,
) CoreError!CheckpointResult {
    const tail_len = text.len - start_pos;
    const cap = tail_len +| (tail_len >> 1) +| 16;
    var fo: FastOut = try initFastOut(gpa, out, stack_buf, cap);
    errdefer fo.finish();

    const lookup_data = if (typing_mode) to_script_data else from_script_data;
    const combined = if (typing_mode) &to_script_data.typing_combined_char_lookup else &from_script_data.combined_char_lookup;
    const compact_map = if (typing_mode) to_script_data.compact_typing_map else from_script_data.compact_map;
    const overflow = lookup_data.overflow_transitions;
    const text_to_krama_map = if (typing_mode) to_script_data.typing_text_to_krama_map else from_script_data.text_to_krama_map;
    const to_blob = to_script_data.krama_text_blob.ptr;
    const to_meta = to_script_data.krama_meta;

    // In `TypingToOther`, only `prev_ctx.len` (0..3) is observed.
    var ctx_len: u8 = if (typing_mode) start_prev_ctx.len else 0;
    var cp_in_pos: usize = start_pos;
    var cp_tail_len: usize = 0;
    var cp_ctx_len: u8 = ctx_len;

    const len = text.len;
    var byte_pos: usize = start_pos;

    while (byte_pos < len) {
        if (comptime track_checkpoint) {
            cp_in_pos = byte_pos;
            cp_tail_len = fo.len;
            cp_ctx_len = ctx_len;
        }

        const d = try helpers.decodeFastAscii(trusted_utf8, text, byte_pos);
        const ch = d.cp;
        const ch_len: usize = d.len;

        if (!use_native_numerals and ch >= '0' and ch <= '9') {
            if (typing_mode) ctx_len = 0;
            try fo.pushByte(@intCast(ch));
            byte_pos += 1;
            continue;
        }

        const raw = combined.getRawAscii(ch);
        if (raw >= schema.direct_krama_flag) {
            if (raw < schema.skip_char_tag) {
                byte_pos += ch_len;
                if (typing_mode) ctx_len = 0;
                const krama_idx: usize = raw & ~schema.direct_krama_flag;
                if (krama_idx < to_meta.len) try fo.pushKramaMeta(to_blob, to_meta[krama_idx]);
            } else if (raw == schema.skip_char_tag) {
                if (typing_mode) ctx_len = 0;
                try fo.pushByte(@intCast(ch));
                byte_pos += 1;
            } else {
                const ch_slice = text[byte_pos..][0..ch_len];
                byte_pos += ch_len;
                if (typing_mode) ctx_len = 0;
                try fo.pushStrSmall(ch_slice);
            }
            continue;
        }

        // Compact 24-byte trie walk
        var match_index: usize = raw;
        var entry: *const CompactMapEntry = &compact_map[match_index];
        var scan_pos = byte_pos + ch_len;
        if (entry.hasTransitions() and scan_pos < len) {
            while (true) {
                const has_trans = entry.hasTransitions();
                if (scan_pos < len) {
                    const is_multi = scan_pos > byte_pos + ch_len;
                    if (has_trans or is_multi) {
                        const nd = try helpers.decodeFastAscii(trusted_utf8, text, scan_pos);
                        if (has_trans) {
                            if (entry.nextTarget(nd.cp, overflow)) |next_idx| {
                                match_index = next_idx;
                                scan_pos += nd.len;
                                entry = &compact_map[match_index];
                                continue;
                            }
                        }
                        if (is_multi and helpers.isLatinCombiningMark(nd.cp)) {
                            if (nfdSplitBeforeMarkedLetterStr(lookup_data, text_to_krama_map, typing_mode, match_index, text[byte_pos..scan_pos], nd.cp)) |head_index| {
                                match_index = head_index;
                                scan_pos = byte_pos + text_to_krama_map.text(head_index).len;
                                entry = &compact_map[match_index];
                            }
                        }
                    }
                }
                break;
            }
        }

        // Standard-scheme ॐ-inside-word check (only triggers when matched krama is OM = 0).
        if (om_only_at_word_start and entry.single_krama == helpers.om_krama_index) {
            if (splitOmInsideWordStr(lookup_data, text_to_krama_map, typing_mode, match_index, text, byte_pos)) |new_idx| {
                match_index = new_idx;
                scan_pos = byte_pos + text_to_krama_map.text(new_idx).len;
                entry = &compact_map[match_index];
            }
        }

        const match_slice = text[byte_pos..scan_pos];
        byte_pos = scan_pos;

        if (typing_mode and entry.custom_back_ref >= 0 and
            @as(usize, @intCast(entry.custom_back_ref)) < to_script_data.custom_script_chars_arr.len())
        {
            const custom_item = to_script_data.custom_script_chars_arr.at(@intCast(entry.custom_back_ref));
            if (entry.hasNext()) {
                if (match_slice.len > 0 and ctx_len < helpers.prev_context_max_len) ctx_len += 1;
            } else {
                ctx_len = 0;
            }
            try fo.pushStrSmall(custom_item.text);
            continue;
        }

        if (entry.single_krama >= 0) {
            @branchHint(.likely);
            if (typing_mode) {
                if (entry.hasNext()) {
                    if (match_slice.len > 0 and ctx_len < helpers.prev_context_max_len) ctx_len += 1;
                } else {
                    ctx_len = 0;
                }
            }
            const k: usize = @intCast(entry.single_krama);
            if (k < to_meta.len) try fo.pushKramaMeta(to_blob, to_meta[k]);
            continue;
        }

        switch (entry.krama_kind) {
            .has_output => {
                if (typing_mode) {
                    if (entry.hasNext()) {
                        if (match_slice.len > 0 and ctx_len < helpers.prev_context_max_len) ctx_len += 1;
                    } else {
                        ctx_len = 0;
                    }
                }
                if (text_to_krama_map.krama(match_index)) |krama| {
                    for (krama) |k| {
                        if (k >= 0) try fo.pushKramaIndex(to_script_data, @intCast(k));
                    }
                }
            },
            .prefix_only => {
                if (typing_mode) {
                    if (entry.hasNext()) {
                        if (match_slice.len > 0 and ctx_len < helpers.prev_context_max_len) ctx_len += 1;
                    } else {
                        ctx_len = 0;
                    }
                }
                try fo.pushStrSmall(match_slice);
            },
            .none => {
                if (entry.fallback_krama_idx >= 0) {
                    if (typing_mode) {
                        if (entry.hasNext()) {
                            if (match_slice.len > 0 and ctx_len < helpers.prev_context_max_len) ctx_len += 1;
                        } else {
                            ctx_len = 0;
                        }
                    }
                    try fo.pushKramaIndex(to_script_data, @intCast(entry.fallback_krama_idx));
                } else {
                    if (typing_mode) ctx_len = 0;
                    try fo.pushStrSmall(match_slice);
                }
            },
        }
    }

    fo.finish();
    return .{
        .context_length = if (typing_mode) ctx_len else 0,
        .next_in_pos = cp_in_pos,
        .tail_settled_len = cp_tail_len,
        .next_prev_ctx = .{ .state = 0, .len = cp_ctx_len },
    };
}

// ---- the core dispatch + generic cursor path ----

pub fn transliterateTextCore(
    comptime allow_typing: bool,
    gpa: Allocator,
    scratch: *Scratch,
    out: *std.ArrayList(u8),
    text_in: []const u8,
    from_script: Script,
    to_script: Script,
    from_script_data: *const ScriptData,
    to_script_data: *const ScriptData,
    trans_options: *const CustomOptions,
    rules: []const Rule,
    options: TransliterationFnOptions,
) CoreError!usize {
    var opts = options;
    if (!allow_typing) opts.typing_mode = false;
    opts.use_native_numerals = opts.use_native_numerals and !trans_options.normal_to_brahmic_keep_ascii_numerals;
    opts.include_inherent_vowel = opts.include_inherent_vowel or trans_options.normal_to_brahmic_include_inherent_vowel;
    std.debug.assert(!opts.typing_mode or from_script == .normal);

    var text = text_in;
    if (allow_typing and opts.typing_mode and from_script == .normal) {
        text = try helpers.applyTypingInputAliases(gpa, text, to_script, &scratch.alias, &scratch.alias_tmp);
    }
    text = try custom_rules.applyCustomReplaceRules(gpa, text, from_script_data, rules, .input, &scratch.replace_in);

    const mode: ContextMode = .of(from_script, from_script_data, to_script_data, opts.typing_mode);
    const track_result_pieces = rules.len != 0 or
        (to_script == .sinhala and trans_options.all_to_sinhala_use_conjunct_enabling_halant);

    // Zero-cursor streaming fast paths (Brahmic->Brahmic, Other->Brahmic, Brahmic->Other, Other->Other).
    if (!track_result_pieces and !helpers.isScriptTamilExt(from_script) and !helpers.isScriptTamilExt(to_script)) {
        switch (mode) {
            .none => if (!opts.typing_mode and !trans_options.normal_to_all_use_typing_chars) {
                if (from_script_data.isBrahmic() and to_script_data.isBrahmic()) {
                    return transliterateBrahmicToBrahmicFast(gpa, out, null, text, from_script_data, to_script_data, opts.use_native_numerals);
                }
                if (from_script_data.isOther() and to_script_data.isOther() and
                    !(trans_options.all_to_normal_preserve_specific_chars and to_script == .normal))
                {
                    const om_word_start = helpers.isStandardScheme(from_script) or helpers.isStandardScheme(to_script);
                    const r = try transliterateOtherToOtherFast(false, false, false, gpa, out, null, text, 0, .{}, from_script_data, to_script_data, opts.use_native_numerals, om_word_start);
                    return r.context_length;
                }
            },
            .other_to_brahmic => switch (to_script_data.kind) {
                .brahmic => |b| {
                    if (allow_typing and opts.typing_mode) {
                        const r = try transliterateOtherToBrahmicFast(true, false, false, false, gpa, out, null, text, 0, .{}, from_script_data, to_script_data, b.halant, b.nuqta, opts.use_native_numerals, opts.include_inherent_vowel);
                        return r.context_length;
                    } else if (!trans_options.normal_to_all_use_typing_chars) {
                        if (builtin.mode != .small and opts.use_native_numerals and !opts.include_inherent_vowel) {
                            const r = try transliterateOtherToBrahmicFast(false, false, false, true, gpa, out, null, text, 0, .{}, from_script_data, to_script_data, b.halant, b.nuqta, true, false);
                            return r.context_length;
                        }
                        const r = try transliterateOtherToBrahmicFast(false, false, false, false, gpa, out, null, text, 0, .{}, from_script_data, to_script_data, b.halant, b.nuqta, opts.use_native_numerals, opts.include_inherent_vowel);
                        return r.context_length;
                    }
                },
                .other => {},
            },
            .brahmic_to_other => if (!opts.typing_mode and !trans_options.normal_to_all_use_typing_chars and
                !(trans_options.all_to_normal_preserve_specific_chars and to_script == .normal))
            {
                if (from_script_data.kind == .brahmic and to_script_data.kind == .other) {
                    const b = from_script_data.kind.brahmic;
                    const o = to_script_data.kind.other;
                    return transliterateBrahmicToOtherFast(gpa, out, null, text, from_script_data, to_script_data, b.halant, b.nuqta, o.schwa_character, opts.use_native_numerals);
                }
            },
            .typing_to_other => if (allow_typing and to_script != .normal) {
                const om_word_start = helpers.isStandardScheme(from_script) or helpers.isStandardScheme(to_script);
                const r = try transliterateOtherToOtherFast(true, false, false, gpa, out, null, text, 0, .{}, from_script_data, to_script_data, opts.use_native_numerals, om_word_start);
                return r.context_length;
            },
        }
    }

    return transliterateGeneric(gpa, scratch, out, text, from_script, to_script, from_script_data, to_script_data, trans_options, rules, opts, mode, track_result_pieces);
}

/// Generic cursor-based transliteration (handles custom rules, Tamil-Extended, Sinhala
/// conjunct-enabling halant, preserve_specific_chars, use_typing_chars).
pub noinline fn transliterateGeneric(
    gpa: Allocator,
    scratch: *Scratch,
    out: *std.ArrayList(u8),
    text: []const u8,
    from_script: Script,
    to_script: Script,
    from_script_data: *const ScriptData,
    to_script_data: *const ScriptData,
    trans_options: *const CustomOptions,
    rules: []const Rule,
    opts: TransliterationFnOptions,
    mode: ContextMode,
    track_result_pieces: bool,
) CoreError!usize {
    @setEvalBranchQuota(20_000);
    const result_capacity = if (mode == .other_to_brahmic) text.len *| 3 else text.len;

    var ctx: Ctx = .init(
        mode,
        from_script,
        to_script,
        from_script_data,
        to_script_data,
        trans_options,
        rules,
        opts,
        try .init(gpa, text, &scratch.chars),
        try .init(gpa, out, &scratch.offsets, result_capacity, track_result_pieces),
    );

    const chars_len = ctx.cursor.charCount();
    while (ctx.cursor.pos < chars_len) {
        const text_index = ctx.cursor.pos;
        const ch = ctx.cursor.peek() orelse break;

        if (skipConsumedTaExtSuperscript(&ctx, text_index)) continue;
        if (try emitPassthroughChar(&ctx, ch, text_index)) continue;

        const text_match = ctx.matchTextToKrama(ch, text_index);
        if (text_match.superscript) |s| ctx.ta_ext_skip_index = @intCast(s.index);
        if (text_match.index) |match_index| {
            const detached = if (text_match.superscript) |s| s.detached else false;
            if (try emitMatch(&ctx, match_index, detached)) continue;
        } else {
            ctx.cursor.advance(1);
        }

        try emitKramaChar(&ctx, ch, text_match.index);
    }
    try ctx.flushPrevContext();
    const context_length = ctx.prev_context.length();

    if (rules.len != 0) {
        const replaced = try custom_rules.applyCustomReplaceRules(gpa, out.items, to_script_data, rules, .output, &scratch.replace_out);
        if (replaced.ptr != out.items.ptr) {
            out.clearRetainingCapacity();
            try out.appendSlice(gpa, replaced);
        }
    }
    return context_length;
}

// ---- options resolution ----

fn scriptTypeMatches(expected: schema.CustomOptionScriptType, data: *const ScriptData) bool {
    return switch (expected) {
        .all => true,
        .brahmic => data.isBrahmic(),
        .other => data.isOther(),
    };
}

pub fn getActiveCustomOptions(lipi_data: *const schema.LipiData, from_script_data: *const ScriptData, to_script_data: *const ScriptData, input_options: ?*const CustomOptions) CustomOptions {
    const input = input_options orelse return .{};
    var active: CustomOptions = .{};
    for (lipi_data.custom_options, 0..) |info, i| {
        const key: CustomOptions.Key = @fromBackingInt(@intCast(i));
        const from_matches = (if (info.from_script_type) |t| scriptTypeMatches(t, from_script_data) else false) or
            (if (info.from_script_name) |tl| tl.contains(from_script_data.script_name) else false);
        if (!from_matches) continue;
        const to_matches = (if (info.to_script_type) |t| scriptTypeMatches(t, to_script_data) else false) or
            (if (info.to_script_name) |tl| tl.contains(to_script_data.script_name) else false);
        if (to_matches) active.set(key, input.get(key));
    }
    return active;
}

pub fn resolveTransliterationRules(
    gpa: Allocator,
    lipi_data: *const schema.LipiData,
    from_script_data: *const ScriptData,
    to_script_data: *const ScriptData,
    input_options: ?*const CustomOptions,
    rules: *std.ArrayList(Rule),
) Error!CustomOptions {
    rules.clearRetainingCapacity();
    if (input_options == null) return .{};
    const active = getActiveCustomOptions(lipi_data, from_script_data, to_script_data, input_options);
    for (lipi_data.custom_options, 0..) |info, i| {
        if (!active.get(@fromBackingInt(@intCast(i)))) continue;
        for (0..info.rules.len) |ri| try rules.append(gpa, info.ruleAt(ri));
    }
    return active;
}

// ---- differential fast-path vs generic-path parity tests ----

const testing = std.testing;
const loader = @import("../script_data/loader.zig");

test "all four fast paths match generic cursor path identically" {
    const gpa = testing.allocator;
    const data = loader.get();
    const Pair = struct { from: Script, to: Script, inputs: []const []const u8 };
    const pairs = [_]Pair{
        .{ .from = .devanagari, .to = .telugu, .inputs = &.{
            "नमस्कारः श्रीकृष्णः १२३ 0123",
            "क्\u{200D}ष क\u{200C}्ष र\u{200D}्य क़ ड़ ॐ ~ !@#",
            "क\u{093c}ख\u{094d}ग\u{093e}",
        } },
        .{ .from = .tamil, .to = .devanagari, .inputs = &.{
            "ஸாத்ம்ய கம் கௌம் ம் ம்ஹ க\u{0952}ம்",
            "கொம் 123 ~",
        } },
        .{ .from = .devanagari, .to = .brahmi, .inputs = &.{"नमस्कारः शङ्खः ०१२३"} },
        .{ .from = .brahmi, .to = .tamil, .inputs = &.{"𑀰𑀗𑁆𑀔 𑀓𑀹 𑁇 𑁈"} },
        .{ .from = .devanagari, .to = .normal, .inputs = &.{
            "नमस्कारः क्\u{200D}ष क\u{200C}्ष र\u{200D}्य क़ ड़ 123 ~",
            "क\u{094d} क\u{093c} क\u{093c}ा क\u{093c}\u{094d}",
        } },
        .{ .from = .tamil, .to = .iast, .inputs = &.{"ஸாத்ம்ய கம் கௌம் ம் க\u{0952}ம் 123"} },
        .{ .from = .normal, .to = .devanagari, .inputs = &.{
            "namaskAraH kAUM k.h kqq kc k0 x #x",
            "k\u{094d} k\u{093c} ~ !@ 12345",
            "ka\u{0069}\u{0304} k\u{0068}\u{0323} shhaShTha",
        } },
        .{ .from = .iast, .to = .devanagari, .inputs = &.{"saṃskṛtam Kṛṣṇa ka\u{0069}\u{0304} k\u{0068}\u{0323} oṃ 123"} },
        .{ .from = .harvard_kyoto, .to = .devanagari, .inputs = &.{"kRSNa ~a 123"} },
        .{ .from = .normal, .to = .brahmi, .inputs = &.{"namaskAraH shaGkhaH k.A1 123"} },
        // Other -> Other (Standard schemes + Romanized + TypingToOther)
        .{ .from = .normal, .to = .iast, .inputs = &.{ "namaskAraH AUM logoM kRShNa 123 ~ shh chh", "ka\u{0069}\u{0304} aiI .L" } },
        .{ .from = .iast, .to = .slp1, .inputs = &.{"oṃ logoṃ saṃskṛtam Kṛṣṇa 123"} },
        .{ .from = .slp1, .to = .itrans, .inputs = &.{"AUM jAUM kfzRaH ~a 123"} },
        .{ .from = .itrans, .to = .harvard_kyoto, .inputs = &.{"AUM kR^iShNa ~Na 123"} },
        .{ .from = .normal, .to = .romanized, .inputs = &.{"namaskAraH shh sh^ chh aiI .L 123"} },
    };

    var scratch: Scratch = .{};
    defer scratch.deinit(gpa);
    var fast_out: std.ArrayList(u8) = .empty;
    defer fast_out.deinit(gpa);
    var generic_out: std.ArrayList(u8) = .empty;
    defer generic_out.deinit(gpa);
    const no_opts: CustomOptions = .{};

    for (pairs) |pair| {
        const from_data = data.get(pair.from);
        const to_data = data.get(pair.to);
        for (pair.inputs) |input| {
            for ([_]bool{ true, false }) |use_native_numerals| {
                for ([_]bool{ false, true }) |include_inherent_vowel| {
                    const typing_modes: []const bool = if (pair.from == .normal) &.{ false, true } else &.{false};
                    for (typing_modes) |typing_mode| {
                        const opts: TransliterationFnOptions = .{
                            .typing_mode = typing_mode,
                            .use_native_numerals = use_native_numerals,
                            .include_inherent_vowel = include_inherent_vowel,
                        };
                        const fast_ctx = try transliterateTextCore(true, gpa, &scratch, &fast_out, input, pair.from, pair.to, from_data, to_data, &no_opts, &.{}, opts);
                        const mode: ContextMode = .of(pair.from, from_data, to_data, typing_mode);
                        const gen_ctx = try transliterateGeneric(gpa, &scratch, &generic_out, input, pair.from, pair.to, from_data, to_data, &no_opts, &.{}, opts, mode, false);
                        try testing.expectEqualStrings(generic_out.items, fast_out.items);
                        try testing.expectEqual(gen_ctx, fast_ctx);
                    }
                }
            }
        }
    }
}
