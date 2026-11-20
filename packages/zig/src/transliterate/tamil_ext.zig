//! Port of `transliterate/tamil_ext.rs`.
//!
//! Tamil-Extended: an aspirated / voiced consonant is the Tamil consonant + a superscript number
//! (க² is ख), and the writer puts the halant, the mAtrA and the Vedic svaras **before** the
//! superscript (க்² is ख्, கி⁴ is घि). So going from it the superscript is read with the
//! consonant before these, and going to it these are written before the superscript already in
//! the result.

const std = @import("std");
const helpers = @import("helpers.zig");
const Ctx = @import("context.zig").Ctx;
const schema = @import("../script_data/schema.zig");
const SmallText = helpers.SmallText;
const Error = helpers.Error;

/// A Tamil-Extended superscript read in Step 1 with the match before it, which is not next to it
/// in the input (a halant, a mAtrA or Vedic svaras are written in between)
pub const TaExtSuperscript = struct {
    /// Index of the superscript in the input: it is skipped when the cursor gets there
    /// (`ta_ext_skip_index`)
    index: usize,
    /// Only Vedic svaras are in between, and no superscript was being skipped: the superscript is
    /// not advanced over with the match
    detached: bool,
};

pub const MatchWithSuperscript = struct { index: usize, superscript: TaExtSuperscript };

/// Step 1, from Tamil-Extended: the match followed by a superscript that comes after a halant or
/// a mAtrA and Vedic svaras, as the writer puts them before it:
///   `[halant | mAtrA | mAtrA mAtrA]? svara* superscript`
///
/// eg. க்² (ख्), கி⁴ (घि), கொ⁴ (घो as ெ + ா), க॒॑⁴ (घ॒॑), க்॒² (ख्॒), கி॒⁴ (घि॒), ரு॒॑² (ऋ॒॑).
///
/// - `next_chars`: the characters that can continue the current match
/// - `char_to_search`: the text of the current match, `end_index` the index after it
/// - `nth_next_character`: the character at `end_index`
pub noinline fn taExtMatchWithSuperscript(
    ctx: *const Ctx,
    halant: []const u8,
    next_chars: []const u21,
    char_to_search: []const u8,
    end_index: usize,
    nth_next_character: ?u21,
) ?MatchWithSuperscript {
    const from_script_data = ctx.from_script_data;
    var sup_index = end_index;
    var sign: ?u21 = null;
    if (nth_next_character) |c| {
        if (helpers.charEqStr(c, halant) or from_script_data.isMatraChar(c)) sign = c;
    }
    if (sign) |s| {
        sup_index += 1;
        // mAtrA duplicates like O = E + A in gEA (or gO as visible when)
        if (from_script_data.isMatraChar(s)) {
            if (ctx.cursor.peekAt(sup_index)) |c| if (from_script_data.isMatraChar(c)) {
                sup_index += 1;
            };
        }
    }
    const svaras_start = sup_index;
    while (helpers.isVedicSvaraTail(ctx.cursor.peekAt(sup_index))) sup_index += 1;
    const sup_character = ctx.cursor.peekAt(sup_index);
    if (!(sign != null or sup_index > svaras_start) or
        !helpers.isTaExtSuperscriptTail(sup_character) or
        std.mem.indexOfScalar(u21, next_chars, sup_character.?) == null or
        // no superscript is being skipped, or (with only svaras in between) the skipped one is
        // inside this match: the ² of க்² in க்²ரு॑² (खृ॑)
        !(ctx.ta_ext_skip_index == -1 or (sign == null and ctx.ta_ext_skip_index < @as(isize, @intCast(end_index)))))
    {
        return null;
    }
    var with_sup: SmallText = .init(&.{char_to_search});
    with_sup.appendChar(sup_character.?);
    const match_index = from_script_data.textToKramaMapIndex(with_sup.get() orelse return null, false) orelse return null;
    // With only svaras in between, a superscript already skipped inside this match (the ² of
    // க்² in க்²ரு॑²) makes up for the one after the svaras in the match length, so the whole
    // match is advanced over.
    return .{
        .index = match_index,
        .superscript = .{ .index = sup_index, .detached = sign == null and ctx.ta_ext_skip_index == -1 },
    };
}

/// Step 1, from Tamil-Extended: the match ends with a halant, or a halant + a letter, that cannot
/// be continued (ல் and ல்ர are the start of ல்ரி² ல்ரீ² (ऌ ॡ)), but the halant starts a mAtrA
/// ending in a superscript (்ரு² ்ரூ² ்ல்ரி² ்ல்ரீ²): stop the match before the halant, so
/// ல்ரு² is read as ல + ்ரு² (लृ) and ல்ல்ரி² as ல + ்ல்ரி² (लॢ, like க்ல்ரி² कॢ)
///
/// Returns the index in `text_to_krama_map` of the text before the halant
pub noinline fn taExtSplitBeforeHalantMatra(
    ctx: *const Ctx,
    halant: []const u8,
    next_chars: []const u21,
    char_to_search: []const u8,
    end_index: usize,
    nth_next_character: ?u21,
) ?usize {
    const from_script_data = ctx.from_script_data;
    // the last two codepoints of the text
    const last = helpers.lastCodepoint(char_to_search) orelse return null;
    const last_start = char_to_search.len - last.len;
    var tail_start: usize = undefined;
    var back: usize = undefined;
    if (helpers.charEqStr(last.cp, halant)) {
        tail_start = last_start;
        back = 1;
    } else {
        const second = helpers.lastCodepoint(char_to_search[0..last_start]) orelse return null;
        if (!helpers.charEqStr(second.cp, halant)) return null;
        tail_start = last_start - second.len;
        back = 2;
    }
    const nth_ch = nth_next_character orelse return null;
    if (tail_start == 0 or
        std.mem.indexOfScalar(u21, next_chars, nth_ch) != null or
        end_index < back)
    {
        return null;
    }
    const input_tail = ctx.cursor.slice(end_index - back, end_index) orelse return null;
    if (!std.mem.eql(u8, input_tail, char_to_search[tail_start..])) return null;

    // the longest text from the halant up to the superscript (after Vedic svaras)
    var tail: SmallText = .init(&.{char_to_search[tail_start..]});
    var tail_end = end_index;
    while (ctx.cursor.peekAt(tail_end)) |c| {
        if (helpers.isTaExtSuperscriptTail(c)) break;
        tail.appendChar(c);
        if (tail.get() == null or from_script_data.textToKramaMapIndex(tail.get().?, false) == null) {
            if (tail.overflow) return null;
            tail.pop();
            break;
        }
        tail_end += 1;
    }
    while (helpers.isVedicSvaraTail(ctx.cursor.peekAt(tail_end))) tail_end += 1;
    const tail_sup = ctx.cursor.peekAt(tail_end);
    if (!helpers.isTaExtSuperscriptTail(tail_sup)) return null;
    tail.appendChar(tail_sup.?);
    const tail_is_matra = blk: {
        const i = from_script_data.textToKramaMapIndex(tail.get() orelse break :blk false, false) orelse break :blk false;
        const krama = from_script_data.text_to_krama_map[i].map.krama orelse break :blk false;
        if (krama.len != 1) break :blk false;
        const item = from_script_data.listItemOfKrama(krama[0]) orelse break :blk false;
        break :blk item.isMatra();
    };
    if (!tail_is_matra) return null;
    return from_script_data.textToKramaMapIndex(char_to_search[0..tail_start], false);
}

/// The characters of the matched text that are not advanced over: `1` when it ends with a
/// superscript that is not next to the rest of it in the input (it is skipped later, see
/// `ta_ext_skip_index`), else `0`.
pub inline fn taExtUnconsumedSuperscriptUnits(
    ctx: *const Ctx,
    superscript_detached: bool,
    matched_text: []const u8,
    matched_char_count: usize,
    map: *const schema.TextToKramaMap,
) usize {
    if (superscript_detached) return 1;
    if (ctx.ta_ext_skip_index == -1 or matched_char_count <= 1) return 0;
    const krama = map.krama orelse return 0;
    if (krama.len == 0) return 0;
    const item = ctx.from_script_data.listItemOfKrama(krama[0]) orelse return 0;
    if (!item.isVyanjana()) return 0;
    const last = helpers.lastCodepoint(matched_text) orelse return 0;
    return @intFromBool(helpers.isTaExtSuperscriptTail(last.cp));
}

/// To Tamil-Extended, the result ends with a superscript: emits the texts of `krama`, a mAtrA /
/// halant or a Vedic svara goes before the superscript.
pub noinline fn emitKramaAfterTaExtSuperscript(ctx: *Ctx, krama: []const i16, to_halant: []const u8) Error!void {
    const to_script_data = ctx.to_script_data;
    // krama sequences are at most ~4 entries in practice; 8 is a safe upper bound (as in Rust)
    var pieces_buf: [8][]const u8 = undefined;
    var pieces_len: usize = 0;
    for (krama) |k| {
        if (k < 0) continue;
        if (pieces_len < pieces_buf.len) {
            pieces_buf[pieces_len] = to_script_data.kramaTextOrEmpty(k);
            pieces_len += 1;
        }
    }
    const pieces = pieces_buf[0..pieces_len];
    const last_is_matra = if (krama.len > 0) if (to_script_data.listItemOfKrama(krama[krama.len - 1])) |k| k.isMatra() else false else false;
    if ((pieces.len == 1 and std.mem.eql(u8, pieces[0], to_halant)) or last_is_matra) {
        try ctx.result.emitPiecesWithReorder(pieces, to_halant, true);
    } else if (pieces.len > 0 and endsWithVedicSvara(pieces[pieces.len - 1])) {
        const last = ctx.result.popLastChar() orelse 0;
        try ctx.result.emitPieces(pieces);
        try ctx.result.emitChar(last);
    } else {
        try ctx.result.emitPieces(pieces);
    }
}

/// `emitKramaAfterTaExtSuperscript` for the text of one krama index (Step 2).
pub noinline fn emitPieceAfterTaExtSuperscript(ctx: *Ctx, krama_index: usize, to_halant: []const u8) Error!void {
    const to_script_data = ctx.to_script_data;
    const piece = to_script_data.kramaTextOrEmpty(@intCast(krama_index));
    const is_matra = if (to_script_data.listItemOfKramaIndex(krama_index)) |k| k.isMatra() else false;
    if (std.mem.eql(u8, piece, to_halant) or is_matra) {
        try ctx.result.emitPiecesWithReorder(&.{piece}, to_halant, true);
    } else if (endsWithVedicSvara(piece)) {
        const last = ctx.result.popLastChar() orelse 0;
        try ctx.result.emit(piece);
        try ctx.result.emitChar(last);
    } else {
        try ctx.result.emit(piece);
    }
}

inline fn endsWithVedicSvara(s: []const u8) bool {
    const last = helpers.lastCodepoint(s) orelse return false;
    return helpers.isVedicSvaraTail(last.cp);
}
