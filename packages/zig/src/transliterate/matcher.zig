//! Port of `transliterate/matcher.rs`. Step 1 of the transliteration: the entry of the text to
//! krama map to read at a position.
//!
//! The map holds the texts of more than one character (and the ones that do not map to a single
//! krama entry). Every entry lists the characters that can continue it (`next`), the scan
//! follows them to the longest text. It does not back out of a longer text, the few cases where
//! the longest text is not the one to read are handled here by name.

const std = @import("std");
const helpers = @import("helpers.zig");
const ctx_mod = @import("context.zig");
const Ctx = ctx_mod.Ctx;
const schema = @import("../script_data/schema.zig");
const ScriptData = schema.ScriptData;
const InputTextCursor = helpers.InputTextCursor;
const SmallText = helpers.SmallText;
const TaExtSuperscript = @import("tamil_ext.zig").TaExtSuperscript;

/// Whether the text before `index` is a syllable that a sign written as a dead consonant (the
/// Tamil anusvAra ம், see `dead_consonant_sign_index`) can go with: a vyanjana (with its inherent
/// vowel), a svara or a mAtrA, looking past Vedic svaras. Else (the start of a word, after a
/// halant, a digit or a sign) it is the consonant + halant (ஸாத்ம்ய -> सात्म्य, not सात्ंय).
fn signHasBase(script_data: *const ScriptData, cursor: *const InputTextCursor, index: usize) bool {
    var end = index;
    while (end > 0 and helpers.isVedicSvaraTail(cursor.peekAt(end - 1))) end -= 1;
    if (end == 0) return false;
    const prev = cursor.peekAt(end - 1) orelse return false;
    const krama_index: ?usize = script_data.kramaIndexOfChar(prev) orelse blk: {
        // a vowel sign or vowel written as its parts (ௌ as ெ + ௗ): the text of the last two
        if (end < 2) break :blk null;
        const text = cursor.slice(end - 2, end) orelse break :blk null;
        const map_index = script_data.textToKramaMapIndex(text, false) orelse break :blk null;
        const krama = script_data.text_to_krama_map[map_index].map.krama orelse break :blk null;
        if (krama.len == 0 or krama[krama.len - 1] < 0) break :blk null;
        break :blk @intCast(krama[krama.len - 1]);
    };
    const item = script_data.listItemOfKramaIndex(krama_index orelse return false) orelse return false;
    return item.isVyanjana() or item.isSvara() or item.isMatra();
}

/// Whether the character at `index` is not read by itself but starts a longer text that is,
/// walking `text_to_krama_map` like Step 1. The Sinhala ZWJ + al-lakuna `‍්` is a halant, while
/// the ZWJ by itself is a custom script character.
pub fn onlyReadInLongerText(script_data: *const ScriptData, cursor: *const InputTextCursor, index: usize) bool {
    const ch = cursor.peekAt(index) orelse return false;
    const hasKrama = struct {
        fn f(data: *const ScriptData, i: usize) bool {
            const krama = data.text_to_krama_map[i].map.krama orelse return false;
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
        if (!script_data.text_to_krama_map[i].map.nextCharsContain(c)) break;
        end += 1;
        map_index = if (cursor.slice(index, end)) |text| script_data.textToKramaMapIndex(text, false) else null;
        if (map_index) |j| if (hasKrama(script_data, j)) {
            read = true;
        };
    }
    return read;
}

/// The result of Step 1
pub const TextMatch = struct {
    /// Index in `text_to_krama_map` of the text to read, `null` if no match
    index: ?usize = null,
    /// From Tamil-Extended: the superscript read with the match, which the cursor skips later
    superscript: ?TaExtSuperscript = null,

    const none: TextMatch = .{};

    inline fn of(index: usize) TextMatch {
        return .{ .index = index };
    }
};

/// The text from `text_index` to `end_index` that is searched in the map: a slice of the input.
/// While a Tamil-Extended superscript is being skipped (`ta_ext_skip_index`) it is left out of it:
/// then the text is built in `buf` (`null` if it does not fit: it is no key).
inline fn scanText(ctx: *const Ctx, text_index: usize, end_index: usize, buf: *SmallText) ?[]const u8 {
    if (ctx.ta_ext_skip_index == -1) return ctx.cursor.slice(text_index, end_index) orelse "";
    return scanTextSkipping(ctx, text_index, end_index, buf);
}

noinline fn scanTextSkipping(ctx: *const Ctx, text_index: usize, end_index: usize, buf: *SmallText) ?[]const u8 {
    const skip_index: usize = @intCast(ctx.ta_ext_skip_index);
    const a = ctx.cursor.slice(text_index, skip_index) orelse "";
    const b = if (end_index > skip_index) ctx.cursor.slice(skip_index + 1, end_index) orelse "" else "";
    buf.* = .init(&.{ a, b });
    return buf.get();
}

/// Decomposed (NFD) text: a letter is its base + combining marks (ī is i + U+0304), and the base
/// can continue the letter before it (a + i is ai, k + h is kh). When the match cannot take the
/// mark after it but its last letter can, the match stops before that letter: kaī is k a ī (कई),
/// not kai + U+0304
///
/// Returns the index in the map of the match without its last letter
noinline fn nfdSplitBeforeMarkedLetter(ctx: *const Ctx, match_index: usize, text_index: usize, end_index: usize) ?usize {
    const mark = ctx.cursor.peekAt(end_index) orelse return null;
    if (!helpers.isLatinCombiningMark(mark) or ctx.text_to_krama_map[match_index].map.nextCharsContain(mark)) return null;
    const head = ctx.cursor.slice(text_index, end_index - 1) orelse return null;
    const last = ctx.cursor.peekAt(end_index - 1) orelse return null;
    const head_index = ctx.lookup_data.textToKramaMapIndex(head, ctx.use_typing_map) orelse return null;
    if (!helpers.isFullyReadKrama(ctx.text_to_krama_map[head_index].map.krama)) return null;
    var last_with_mark: SmallText = .{};
    last_with_mark.appendChar(last);
    last_with_mark.appendChar(mark);
    _ = ctx.lookup_data.textToKramaMapIndex(last_with_mark.get().?, ctx.use_typing_map) orelse return null;
    return head_index;
}

/// Follows the `next` characters of the entries of the map to the longest text at `text_index`,
/// where the character is `ch`.
///
/// Returns the index in `text_to_krama_map` (and from Tamil-Extended the superscript read with it)
inline fn scanLongestMatch(ctx: *const Ctx, ch: u21, text_index: usize) TextMatch {
    const lookup_data = ctx.lookup_data;
    const text_to_krama_map = ctx.text_to_krama_map;
    const use_typing_map = ctx.use_typing_map;

    var scan_units: usize = 0;
    var last_valid_vowel_match_index: ?usize = null;
    const check_vowel_retraction = ctx.mode == .other_to_brahmic and ctx.prevEndsWithVyanjana();

    while (true) {
        const next_char = ctx.cursor.peekAt(text_index + scan_units + 1);
        if (ctx.ta_ext_skip_index != -1 and helpers.isTaExtSuperscriptTail(next_char)) {
            scan_units += 1; // each char is 1 unit
        }

        const end_index = text_index + scan_units + 1;
        const single_char_lookup = scan_units == 0 and ctx.ta_ext_skip_index == -1;
        // The single-char fast path never reads `char_to_search` unless the match has a `next`
        // list, so it is built lazily. It is a slice of the input, or of `buf` (Tamil-Extended).
        var buf: SmallText = undefined;
        var char_to_search: []const u8 = "";
        const found: ?usize = if (single_char_lookup)
            lookup_data.textToKramaMapCharIndex(ch, use_typing_map)
        else blk: {
            char_to_search = scanText(ctx, text_index, end_index, &buf) orelse break :blk null;
            break :blk lookup_data.textToKramaMapIndex(char_to_search, use_typing_map);
        };
        const match_index = found orelse return .none;
        const potential_match = &text_to_krama_map[match_index].map;

        // vowel retraction support (kAUM etc.)
        if (check_vowel_retraction) {
            if (potential_match.krama) |krama| if (krama.len != 0) {
                const krama_id = krama[0];
                if (krama_id >= 0) {
                    const is_single_vowel = krama.len == 1 and if (ctx.to_script_data.listItemOfKrama(krama_id)) |t|
                        t.isSvara() or t.isMatra()
                    else
                        false;
                    if (is_single_vowel) {
                        last_valid_vowel_match_index = match_index;
                    } else if (last_valid_vowel_match_index != null) {
                        return .{ .index = last_valid_vowel_match_index };
                    }
                }
            };
        }

        // extend match if `next` allows it
        const next_chars = potential_match.next_chars;
        if (next_chars.len != 0) {
            const nth_next_character = ctx.cursor.peekAt(end_index);

            // Tamil-Extended special handling (superscript numbers after matra/halant/svara)
            if (ctx.is_from_tamil_ext) if (ctx.from_script_data.halant()) |halant| {
                if (single_char_lookup) char_to_search = ctx.cursor.slice(text_index, end_index) orelse "";
                const search = char_to_search;
                if (ctx.taExtMatchWithSuperscript(halant, next_chars, search, end_index, nth_next_character)) |m| {
                    return .{ .index = m.index, .superscript = m.superscript };
                }
                if (ctx.taExtSplitBeforeHalantMatra(halant, next_chars, search, end_index, nth_next_character)) |index| {
                    return .of(index);
                }
            };

            // Generic: if the next character is in the next list, extend scan and continue
            if (nth_next_character) |nth_ch| {
                if (std.mem.indexOfScalar(u21, next_chars, nth_ch) != null) {
                    scan_units += 1; // each char is 1 unit
                    continue;
                }
            }
        }

        if (scan_units > 0 and ctx.ta_ext_skip_index == -1 and ctx.from_is_other) {
            if (nfdSplitBeforeMarkedLetter(ctx, match_index, text_index, end_index)) |head_index| {
                return .of(head_index);
            }
        }
        return .of(match_index);
    }
}

/// A sign written as a dead consonant (Tamil anusvAra ம்) with no syllable to go with (the start
/// of a word, after a halant): only the consonant is read (in Step 2), the halant next
inline fn isDeadConsonantSignWithoutBase(ctx: *const Ctx, match_index: usize, text_index: usize) bool {
    return ctx.from_script_data.dead_consonant_sign_index == match_index and
        !ctx.use_typing_map and
        !signHasBase(ctx.from_script_data, &ctx.cursor, text_index);
}

/// ॐ inside a word (after a letter) is read as the letters of its text, the longest part of it
/// which is read: IAST logoṃ is लोगों, SLP1 jAUM जाऊं.
///
/// Returns the index in the map of that part, `match_index` if the match is not ॐ inside a word
noinline fn splitOmInsideWord(ctx: *const Ctx, match_index: usize, text_index: usize) usize {
    const text_to_krama_map = ctx.text_to_krama_map;
    if (text_index == 0) return match_index;
    const prev = ctx.cursor.peekAt(text_index - 1) orelse return match_index;
    if (!helpers.isWordChar(prev)) return match_index;
    const krama = text_to_krama_map[match_index].map.krama orelse return match_index;
    if (!(krama.len == 1 and krama[0] == helpers.om_krama_index)) return match_index;

    const matched_text = text_to_krama_map[match_index].text;
    // the codepoint boundaries of the text, from the end (not 0)
    var end = matched_text.len;
    while (end > 0) {
        end -= 1;
        while (end > 0 and matched_text[end] & 0xC0 == 0x80) end -= 1;
        if (end == 0) break;
        if (ctx.lookup_data.textToKramaMapIndex(matched_text[0..end], ctx.use_typing_map)) |index| {
            if (helpers.isFullyReadKrama(text_to_krama_map[index].map.krama)) return index;
        }
    }
    return match_index;
}

/// Step 1: match text_to_krama_map / typing_text_to_krama_map
///
/// Only reads the context: a Tamil-Extended superscript read with the match is returned (the
/// loop then skips it), also when the match itself is dropped here.
///
/// - `ch`: the character at `text_index`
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
