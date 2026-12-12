//! Port of `transliterate/tamil_ext.rs`.

const std = @import("std");
const helpers = @import("helpers.zig");
const Ctx = @import("context.zig").Ctx;
const schema = @import("../script_data/schema.zig");
const SmallText = helpers.SmallText;
const Error = helpers.Error;

pub const TaExtSuperscript = struct {
    index: usize,
    detached: bool,
};

pub const MatchWithSuperscript = struct { index: usize, superscript: TaExtSuperscript };

pub noinline fn taExtMatchWithSuperscript(
    ctx: *const Ctx,
    halant: []const u8,
    entry: schema.CompactMapEntry,
    overflow: schema.Overflow,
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
        !(ctx.ta_ext_skip_index == -1 or (sign == null and ctx.ta_ext_skip_index < @as(isize, @intCast(end_index)))))
    {
        return null;
    }
    const match_index = entry.nextTarget(sup_character.?, overflow) orelse return null;
    return .{
        .index = match_index,
        .superscript = .{ .index = sup_index, .detached = sign == null and ctx.ta_ext_skip_index == -1 },
    };
}

pub noinline fn taExtSplitBeforeHalantMatra(
    ctx: *const Ctx,
    halant: []const u8,
    entry: schema.CompactMapEntry,
    overflow: schema.Overflow,
    char_to_search: []const u8,
    end_index: usize,
    nth_next_character: ?u21,
) ?usize {
    const from_script_data = ctx.from_script_data;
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
        entry.nextTarget(nth_ch, overflow) != null or
        end_index < back)
    {
        return null;
    }
    const input_tail = ctx.cursor.slice(end_index - back, end_index) orelse return null;
    if (!std.mem.eql(u8, input_tail, char_to_search[tail_start..])) return null;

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
        const krama = from_script_data.text_to_krama_map.krama(i) orelse break :blk false;
        if (krama.len != 1) break :blk false;
        break :blk from_script_data.kramaKind(krama[0]) == .matra;
    };
    if (!tail_is_matra) return null;
    return from_script_data.textToKramaMapIndex(char_to_search[0..tail_start], false);
}

pub inline fn taExtUnconsumedSuperscriptUnits(
    ctx: *const Ctx,
    superscript_detached: bool,
    matched_text: []const u8,
    matched_char_count: usize,
    krama_opt: ?[]const i16,
) usize {
    if (superscript_detached) return 1;
    if (ctx.ta_ext_skip_index == -1 or matched_char_count <= 1) return 0;
    const krama = krama_opt orelse return 0;
    if (krama.len == 0) return 0;
    if (ctx.from_script_data.kramaKind(krama[0]) != .vyanjana) return 0;
    const last = helpers.lastCodepoint(matched_text) orelse return 0;
    return @intFromBool(helpers.isTaExtSuperscriptTail(last.cp));
}

pub noinline fn emitKramaAfterTaExtSuperscript(ctx: *Ctx, krama: []const i16, to_halant: []const u8) Error!void {
    const to_script_data = ctx.to_script_data;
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
    const last_is_matra = krama.len > 0 and to_script_data.kramaKind(krama[krama.len - 1]) == .matra;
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

pub noinline fn emitPieceAfterTaExtSuperscript(ctx: *Ctx, krama_index: usize, to_halant: []const u8) Error!void {
    const to_script_data = ctx.to_script_data;
    const piece = to_script_data.kramaTextOfIndex(krama_index);
    const is_matra = to_script_data.kramaMetaOf(krama_index).kind == .matra;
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
