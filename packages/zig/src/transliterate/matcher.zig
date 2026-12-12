//! Port of `transliterate/matcher.rs`. Step 1 of the transliteration (generic cursor path).

const std = @import("std");
const helpers = @import("helpers.zig");
const ctx_mod = @import("context.zig");
const Ctx = ctx_mod.Ctx;
const schema = @import("../script_data/schema.zig");
const ScriptData = schema.ScriptData;
const InputTextCursor = helpers.InputTextCursor;
const SmallText = helpers.SmallText;
const TaExtSuperscript = @import("tamil_ext.zig").TaExtSuperscript;

fn signHasBase(script_data: *const ScriptData, cursor: *const InputTextCursor, index: usize) bool {
    var end = index;
    while (end > 0 and helpers.isVedicSvaraTail(cursor.peekAt(end - 1))) end -= 1;
    if (end == 0) return false;
    const prev = cursor.peekAt(end - 1) orelse return false;
    const krama_index: ?usize = script_data.kramaIndexOfChar(prev) orelse blk: {
        if (end < 2) break :blk null;
        const text = cursor.slice(end - 2, end) orelse break :blk null;
        const map_index = script_data.textToKramaMapIndex(text, false) orelse break :blk null;
        const krama = script_data.text_to_krama_map.krama(map_index) orelse break :blk null;
        if (krama.len == 0 or krama[krama.len - 1] < 0) break :blk null;
        break :blk @intCast(krama[krama.len - 1]);
    };
    const kind = script_data.kramaListMetaOfIndex(krama_index orelse return false).kind;
    return kind == .vyanjana or kind == .svara or kind == .matra;
}

pub fn onlyReadInLongerText(script_data: *const ScriptData, cursor: *const InputTextCursor, index: usize) bool {
    const ch = cursor.peekAt(index) orelse return false;
    const hasKrama = struct {
        fn f(data: *const ScriptData, i: usize) bool {
            const krama = data.text_to_krama_map.krama(i) orelse return false;
            return helpers.kramaHasOutput(krama);
        }
    }.f;
    var map_index = script_data.textToKramaMapCharIndex(ch, false);
    if (script_data.kramaIndexOfChar(ch) != null) return false;
    if (map_index) |i| if (hasKrama(script_data, i)) return false;
    var end = index + 1;
    var read = false;
    while (map_index) |i| {
        const c = cursor.peekAt(end) orelse break;
        const next_idx = script_data.text_to_krama_map.nextTarget(i, c) orelse break;
        end += 1;
        map_index = next_idx;
        if (hasKrama(script_data, next_idx)) read = true;
    }
    return read;
}

pub const TextMatch = struct {
    index: ?usize = null,
    superscript: ?TaExtSuperscript = null,

    const none: TextMatch = .{};

    inline fn of(index: usize) TextMatch {
        return .{ .index = index };
    }
};

noinline fn scanTextSkipping(ctx: *const Ctx, text_index: usize, end_index: usize, buf: *SmallText) ?[]const u8 {
    const skip_index: usize = @intCast(ctx.ta_ext_skip_index);
    const a = ctx.cursor.slice(text_index, skip_index) orelse "";
    const b = if (end_index > skip_index) ctx.cursor.slice(skip_index + 1, end_index) orelse "" else "";
    buf.* = .init(&.{ a, b });
    return buf.get();
}

noinline fn nfdSplitBeforeMarkedLetter(ctx: *const Ctx, match_index: usize, text_index: usize, end_index: usize) ?usize {
    const mark = ctx.cursor.peekAt(end_index) orelse return null;
    if (!helpers.isLatinCombiningMark(mark) or ctx.text_to_krama_map.nextContains(match_index, mark)) return null;
    const head = ctx.cursor.slice(text_index, end_index - 1) orelse return null;
    const last = ctx.cursor.peekAt(end_index - 1) orelse return null;
    const head_index = ctx.lookup_data.textToKramaMapIndex(head, ctx.use_typing_map) orelse return null;
    if (!helpers.isFullyReadKrama(ctx.text_to_krama_map.krama(head_index))) return null;
    var last_with_mark: SmallText = .{};
    last_with_mark.appendChar(last);
    last_with_mark.appendChar(mark);
    _ = ctx.lookup_data.textToKramaMapIndex(last_with_mark.get().?, ctx.use_typing_map) orelse return null;
    return head_index;
}

noinline fn scanLongestMatchWithTaExtSkip(ctx: *const Ctx, text_index: usize) TextMatch {
    const from_script_data = ctx.from_script_data;
    const to_script_data = ctx.to_script_data;
    const lookup_data = ctx.lookup_data;
    const text_to_krama_map = ctx.text_to_krama_map;
    const use_typing_map = ctx.use_typing_map;

    var scan_units: usize = 0;
    var last_valid_vowel_match_index: ?usize = null;
    const check_vowel_retraction = ctx.mode == .other_to_brahmic and ctx.prevEndsWithVyanjana();

    while (true) {
        const next_char = ctx.cursor.peekAt(text_index + scan_units + 1);
        if (next_char != null and helpers.isTaExtSuperscriptTail(next_char)) {
            scan_units += 1;
        }
        const end_index = text_index + scan_units + 1;
        var buf: SmallText = undefined;
        const char_to_search = scanTextSkipping(ctx, text_index, end_index, &buf) orelse return .none;
        const match_index = lookup_data.textToKramaMapIndex(char_to_search, use_typing_map) orelse return .none;
        const entry = text_to_krama_map.entry(match_index);

        if (check_vowel_retraction) {
            if (text_to_krama_map.krama(match_index)) |krama| if (krama.len != 0) {
                const krama_id = krama[0];
                if (krama_id >= 0) {
                    const kind = to_script_data.kramaKind(krama_id);
                    const is_single_vowel = krama.len == 1 and (kind == .svara or kind == .matra);
                    if (is_single_vowel) {
                        last_valid_vowel_match_index = match_index;
                    } else if (last_valid_vowel_match_index != null) {
                        return .{ .index = last_valid_vowel_match_index };
                    }
                }
            };
        }

        if (entry.hasTransitions()) {
            const nth_next_character = ctx.cursor.peekAt(end_index);
            if (ctx.is_from_tamil_ext) if (from_script_data.halant()) |halant| {
                if (ctx.taExtMatchWithSuperscript(halant, entry, text_to_krama_map.overflow, end_index, nth_next_character)) |m| {
                    return .{ .index = m.index, .superscript = m.superscript };
                }
                if (ctx.taExtSplitBeforeHalantMatra(halant, entry, text_to_krama_map.overflow, char_to_search, end_index, nth_next_character)) |index| {
                    return .of(index);
                }
            };
            if (nth_next_character) |nth_ch| {
                if (entry.nextTarget(nth_ch, text_to_krama_map.overflow) != null) {
                    scan_units += 1;
                    continue;
                }
            }
        }
        return .of(match_index);
    }
}

inline fn scanLongestMatch(ctx: *const Ctx, ch: u21, text_index: usize) TextMatch {
    if (ctx.ta_ext_skip_index != -1) {
        return scanLongestMatchWithTaExtSkip(ctx, text_index);
    }

    const from_script_data = ctx.from_script_data;
    const to_script_data = ctx.to_script_data;
    const lookup_data = ctx.lookup_data;
    const text_to_krama_map = ctx.text_to_krama_map;
    const use_typing_map = ctx.use_typing_map;

    var match_index = lookup_data.textToKramaMapCharIndex(ch, use_typing_map) orelse return .none;
    var scan_units: usize = 0;
    var last_valid_vowel_match_index: ?usize = null;
    const check_vowel_retraction = ctx.mode == .other_to_brahmic and ctx.prevEndsWithVyanjana();

    while (true) {
        const end_index = text_index + scan_units + 1;
        const entry = text_to_krama_map.entry(match_index);
        const has_trans = entry.hasTransitions();

        if (check_vowel_retraction and (last_valid_vowel_match_index != null or has_trans)) {
            if (entry.single_krama >= 0) {
                const kind = to_script_data.kramaKind(entry.single_krama);
                if (kind == .svara or kind == .matra) {
                    last_valid_vowel_match_index = match_index;
                } else if (last_valid_vowel_match_index != null) {
                    return .{ .index = last_valid_vowel_match_index };
                }
            } else if (last_valid_vowel_match_index != null) {
                if (text_to_krama_map.krama(match_index)) |krama| {
                    if (krama.len > 0 and krama[0] >= 0) {
                        return .{ .index = last_valid_vowel_match_index };
                    }
                }
            }
        }

        if (has_trans) {
            const nth_next_character = ctx.cursor.peekAt(end_index);
            if (ctx.is_from_tamil_ext) if (from_script_data.halant()) |halant| {
                if (ctx.taExtMatchWithSuperscript(halant, entry, text_to_krama_map.overflow, end_index, nth_next_character)) |m| {
                    return .{ .index = m.index, .superscript = m.superscript };
                }
                const char_to_search = text_to_krama_map.text(match_index);
                if (ctx.taExtSplitBeforeHalantMatra(halant, entry, text_to_krama_map.overflow, char_to_search, end_index, nth_next_character)) |index| {
                    return .of(index);
                }
            };
            if (nth_next_character) |nth_ch| {
                if (entry.nextTarget(nth_ch, text_to_krama_map.overflow)) |next_idx| {
                    match_index = next_idx;
                    scan_units += 1;
                    continue;
                }
            }
        }

        if (scan_units > 0 and ctx.from_is_other) {
            if (ctx.cursor.peekAt(end_index)) |c| if (helpers.isLatinCombiningMark(c)) {
                if (nfdSplitBeforeMarkedLetter(ctx, match_index, text_index, end_index)) |head_index| {
                    return .of(head_index);
                }
            };
        }
        return .of(match_index);
    }
}

inline fn isDeadConsonantSignWithoutBase(ctx: *const Ctx, match_index: usize, text_index: usize) bool {
    return ctx.from_script_data.dead_consonant_sign_index == match_index and
        !ctx.use_typing_map and
        !signHasBase(ctx.from_script_data, &ctx.cursor, text_index);
}

noinline fn splitOmInsideWord(ctx: *const Ctx, match_index: usize, text_index: usize) usize {
    const text_to_krama_map = ctx.text_to_krama_map;
    if (text_index == 0) return match_index;
    const prev = ctx.cursor.peekAt(text_index - 1) orelse return match_index;
    if (!helpers.isWordChar(prev)) return match_index;
    const krama = text_to_krama_map.krama(match_index) orelse return match_index;
    if (!(krama.len == 1 and krama[0] == helpers.om_krama_index)) return match_index;

    const matched_text = text_to_krama_map.text(match_index);
    var end = matched_text.len;
    while (end > 0) {
        end -= 1;
        while (end > 0 and matched_text[end] & 0xC0 == 0x80) end -= 1;
        if (end == 0) break;
        if (ctx.lookup_data.textToKramaMapIndex(matched_text[0..end], ctx.use_typing_map)) |index| {
            if (helpers.isFullyReadKrama(text_to_krama_map.krama(index))) return index;
        }
    }
    return match_index;
}

pub inline fn matchTextToKrama(ctx: *const Ctx, ch: u21, text_index: usize) TextMatch {
    var text_match = scanLongestMatch(ctx, ch, text_index);
    const match_index = text_match.index orelse return text_match;
    if (isDeadConsonantSignWithoutBase(ctx, match_index, text_index)) {
        text_match.index = null;
    } else if (ctx.om_only_at_word_start) {
        text_match.index = splitOmInsideWord(ctx, match_index, text_index);
    }
    return text_match;
}
