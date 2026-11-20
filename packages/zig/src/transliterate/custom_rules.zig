//! Port of `transliterate/custom_rules.rs`: the rules of the enabled custom options.

const std = @import("std");
const Allocator = std.mem.Allocator;
const helpers = @import("helpers.zig");
const Ctx = @import("context.zig").Ctx;
const schema = @import("../script_data/schema.zig");
const ScriptData = schema.ScriptData;
const Rule = schema.Rule;
const CheckIn = schema.CheckIn;
const Error = helpers.Error;

/// The text of the krama indexes `krama` of `data`, appended to `out`.
fn appendKramaText(gpa: Allocator, out: *std.ArrayList(u8), data: *const ScriptData, krama: []const i16) Error!void {
    for (krama) |k| try out.appendSlice(gpa, data.kramaTextOrEmpty(k));
}

/// Buffers for `applyCustomReplaceRules` (reused between calls).
pub const ReplaceBuffers = struct {
    /// the two texts that are swapped between the replaces
    a: std.ArrayList(u8) = .empty,
    b: std.ArrayList(u8) = .empty,
    /// search and replacement texts
    search: std.ArrayList(u8) = .empty,
    replace: std.ArrayList(u8) = .empty,
    prev: std.ArrayList(u8) = .empty,

    pub fn deinit(bufs: *ReplaceBuffers, gpa: Allocator) void {
        bufs.a.deinit(gpa);
        bufs.b.deinit(gpa);
        bufs.search.deinit(gpa);
        bufs.replace.deinit(gpa);
        bufs.prev.deinit(gpa);
    }
};

/// Only applies rules marked with `use_replace=true` (a plain replace-all pass).
///
/// Returns `text_in` itself when no rule changed it, else the text in `bufs.a` or `bufs.b`
/// (valid until the next call with `bufs`). `text_in` must not point into `bufs`.
pub fn applyCustomReplaceRules(
    gpa: Allocator,
    text_in: []const u8,
    script_data: *const ScriptData,
    rules: []const *const Rule,
    allowed: CheckIn,
    bufs: *ReplaceBuffers,
) Error![]const u8 {
    var text = text_in;
    // `text` is `text_in`, or the last written of `a` / `b`; the next replace writes the other
    var cur: ?*std.ArrayList(u8) = null;

    for (rules) |rule| {
        if (!(rule.useReplace() == true and rule.checkIn() == allowed)) continue;
        switch (rule.*) {
            .replace_prev_krama_keys => |r| {
                bufs.prev.clearRetainingCapacity();
                try appendKramaText(gpa, &bufs.prev, script_data, r.prev);
                for (r.following) |follow_krama_index| {
                    const follow = script_data.kramaTextOrEmpty(follow_krama_index);
                    if (follow.len == 0) continue;
                    bufs.search.clearRetainingCapacity();
                    try bufs.search.appendSlice(gpa, bufs.prev.items);
                    try bufs.search.appendSlice(gpa, follow);
                    if (std.mem.indexOf(u8, text, bufs.search.items) == null) continue;
                    bufs.replace.clearRetainingCapacity();
                    for (r.replace_with) |k| {
                        if (k >= 0) try bufs.replace.appendSlice(gpa, script_data.kramaTextOrEmpty(k));
                    }
                    try bufs.replace.appendSlice(gpa, follow);
                    text = try replaceInto(gpa, bufs, &cur, text, bufs.search.items, bufs.replace.items);
                }
            },
            .direct_replace => |r| {
                bufs.replace.clearRetainingCapacity();
                if (r.replace_text) |t| {
                    try bufs.replace.appendSlice(gpa, t);
                } else {
                    for (r.replace_with) |k| {
                        if (k >= 0) try bufs.replace.appendSlice(gpa, script_data.kramaTextOrEmpty(k));
                    }
                }
                for (r.to_replace) |grp| {
                    bufs.search.clearRetainingCapacity();
                    try appendKramaText(gpa, &bufs.search, script_data, grp);
                    if (bufs.search.items.len == 0 or std.mem.indexOf(u8, text, bufs.search.items) == null) continue;
                    text = try replaceInto(gpa, bufs, &cur, text, bufs.search.items, bufs.replace.items);
                }
            },
        }
    }
    return text;
}

/// Writes `text` with `needle` replaced into the buffer of `bufs` that `text` is not in.
fn replaceInto(gpa: Allocator, bufs: *ReplaceBuffers, cur: *?*std.ArrayList(u8), text: []const u8, needle: []const u8, replacement: []const u8) Error![]const u8 {
    const dst = if (cur.* == &bufs.a) &bufs.b else &bufs.a;
    dst.clearRetainingCapacity();
    try helpers.replaceAll(gpa, dst, text, needle, replacement);
    cur.* = dst;
    return dst.items;
}

/// Applies the custom rules after a match (`next_in_match` is `null`), or between two pieces of
/// one match (only the rules that can apply there: `direct_replace` and the input side
/// `replace_prev_krama_keys`), `next_in_match` then is the krama of the next piece.
///
/// - `match_start`: index of the first character of the match in the input
/// - `next_index`: index of the character after the match (read when `next_in_match` is `null`)
/// - `match_krama`: the krama of the match read so far (all of it after the match)
pub fn applyCustomTransRules(ctx: *Ctx, match_start: isize, next_index: isize, match_krama: []const i16, next_in_match: ?i16) Error!void {
    for (ctx.custom_rules) |rule| {
        switch (rule.*) {
            .replace_prev_krama_keys => |r| {
                // bail out if any prev index is negative
                if (r.use_replace == true or for (r.prev) |n| {
                    if (n < 0) break true;
                } else false) continue;
                if (r.check_in != .output) {
                    try applyPrevKramaRuleOnInput(ctx, r.prev, r.following, r.replace_with, match_start, next_index, match_krama, next_in_match);
                } else if (next_in_match == null) {
                    // the output side rule sees whole matches only, not the pieces of one
                    try applyPrevKramaRuleOnOutput(ctx, r.prev, r.following, r.replace_with);
                }
            },
            .direct_replace => |r| {
                if (r.use_replace == true) continue;
                try applyDirectReplaceRule(ctx, r.to_replace, r.replace_with, r.replace_text, r.check_in == .output, next_index, next_in_match);
            },
        }
    }
}

/// Whether `prev` (krama indexes) is what was read before the end of the match.
///
/// The letters read, not the input characters: the end of `prev` is compared with the krama of
/// this match, the rest with the characters before the match
fn prevKramaMatchesInput(ctx: *const Ctx, prev: []const i16, match_krama: []const i16, match_start: isize) bool {
    // `match_krama` from the end, without the negative entries
    var krama_i: usize = match_krama.len;
    var input_index = match_start;
    var p = prev.len;
    while (p > 0) {
        p -= 1;
        const expected = prev[p];
        const got_krama: ?i16 = while (krama_i > 0) {
            krama_i -= 1;
            if (match_krama[krama_i] >= 0) break match_krama[krama_i];
        } else null;
        if (got_krama) |got| {
            if (got != expected) return false;
            continue;
        }
        input_index -= 1;
        if (input_index < 0) return false;
        const s = ctx.cursor.peekAtStr(@intCast(input_index)) orelse return false;
        const got = ctx.from_script_data.kramaIndexOfText(s) orelse return false;
        if (expected < 0 or got != @as(usize, @intCast(expected))) return false;
    }
    return true;
}

/// `replace_prev_krama_keys` checked in the input: `prev` read before, a `following` read next
fn applyPrevKramaRuleOnInput(
    ctx: *Ctx,
    prev: []const i16,
    following: []const i16,
    replace_with: []const i16,
    match_start: isize,
    next_index: isize,
    match_krama: []const i16,
    next_in_match: ?i16,
) Error!void {
    if (match_start < 0 or next_index < 0) return;
    if (!prevKramaMatchesInput(ctx, prev, match_krama, match_start)) return;
    const next_krama: ?i16 = next_in_match orelse blk: {
        const next_ch = ctx.cursor.peekAt(@intCast(next_index)) orelse break :blk null;
        const cs: helpers.CharStr = .init(next_ch);
        const i = ctx.from_script_data.kramaIndexOfText(cs.slice()) orelse break :blk null;
        break :blk @truncate(@as(isize, @intCast(i)));
    };
    const next = next_krama orelse return;
    if (std.mem.indexOfScalar(i16, following, next) != null) {
        try ctx.result.rewriteTailKrama(prev.len, ctx.to_script_data, replace_with, null);
    }
}

/// `replace_prev_krama_keys` checked in the output: the last piece is a `following`, `prev` is
/// before it
fn applyPrevKramaRuleOnOutput(ctx: *Ctx, prev: []const i16, following: []const i16, replace_with: []const i16) Error!void {
    const to_script_data = ctx.to_script_data;
    const last_piece = ctx.result.lastPiece() orelse return;
    const following_idx = to_script_data.kramaIndexOfText(last_piece) orelse return;
    if (std.mem.indexOfScalar(i16, following, @truncate(@as(isize, @intCast(following_idx)))) == null) return;
    const matched_len = helpers.matchPrevKramaSequence(to_script_data, &ctx.result, -2, prev) orelse return;
    // `last_piece` points into the result: `rewriteTailKrama` copies it before changing it
    try ctx.result.rewriteTailKrama(matched_len + 1, to_script_data, replace_with, last_piece);
}

/// `direct_replace`: the end of the result is one of the `to_replace` groups
fn applyDirectReplaceRule(
    ctx: *Ctx,
    to_replace: []const []const i16,
    replace_with: []const i16,
    replace_text: ?[]const u8,
    check_in_output: bool,
    next_index: isize,
    next_in_match: ?i16,
) Error!void {
    const lookup_data = if (check_in_output) ctx.to_script_data else ctx.from_script_data;
    // a joiner is not added next to one already in the text (the Sinhala conjunct ZWJ before a
    // ZWJ, or before a ZWNJ asking for no conjunct)
    if (next_in_match == null and next_index >= 0) {
        if (replace_text) |t| {
            const zwj: helpers.CharStr = comptime .init(helpers.zwj);
            if (std.mem.endsWith(u8, t, zwj.slice())) {
                if (ctx.cursor.peekAt(@intCast(next_index))) |c| {
                    if (c == helpers.zwj or c == helpers.zwnj) return;
                }
            }
        }
    }

    for (to_replace) |search_group| {
        if (for (search_group) |n| {
            if (n < 0) break true;
        } else false) continue;
        const matched_len = helpers.matchPrevKramaSequence(lookup_data, &ctx.result, -1, search_group) orelse continue;
        if (replace_text) |t| {
            try ctx.result.rewriteTailText(matched_len, t);
        } else {
            try ctx.result.rewriteTailKrama(matched_len, lookup_data, replace_with, null);
        }
        return;
    }
}
