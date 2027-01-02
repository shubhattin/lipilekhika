const std = @import("std");
const encoding = @import("encoding.zig");
const helpers = @import("helpers.zig");
const matcher = @import("matcher.zig");

/// Applies the custom rules after a match (`next_in_match` is `null`), or between two pieces of one
/// match, `next_in_match` then is the krama of the next piece.
///
/// - `match_start`: the first character of the match in the input, `run.pos` is after it
/// - `match_krama`: the krama of the match read so far (all of it after the match)
pub fn apply(run: anytype, match_start: usize, match_krama: []const i16, next_in_match: ?i16) !void {
    const E = @TypeOf(run.*).Encoding;
    const from = run.config.from;
    const next_char = if (next_in_match != null) encoding.end_of_text else E.charAt(run.text, run.pos);
    const next_krama = next_in_match orelse from.kramaOfChar(next_char);
    for (run.config.custom_rules) |rule| switch (rule) {
        // `prev` was read before, a `following` comes next
        .replace_prev_krama_keys => |r| {
            if (std.mem.findScalar(i16, r.following, next_krama) != null and
                wasRead(run, r.prev, match_krama, match_start))
            {
                try replaceLastPieces(run, r.prev.len, r.replace_with);
            }
        },
        .direct_replace => |r| {
            // a joiner is not added next to one already in the text (the Sinhala conjunct ZWJ
            // before a ZWJ, or before a ZWNJ asking for no conjunct)
            if (encoding.Utf8.lastChar(r.replace_text) == helpers.zwj and
                (next_char == helpers.zwj or next_char == helpers.zwnj)) continue;
            for (r.to_replace) |krama| if (lastPieceIs(run, krama)) {
                try replaceLastPieces(run, 1, r.replace_with);
                // (a text is not krama specific for a certain script)
                try run.putText(r.replace_text);
                break;
            };
        },
    };
}

/// Whether the text that was written last is `krama`.
///
/// Several kramas can have the same text in a script (the short and long `e` in Devanagari), the
/// rules are for the first one with it.
fn lastPieceIs(run: anytype, krama: i16) bool {
    const Run = @TypeOf(run.*);
    const text = run.config.to.kramaText(krama);
    const pieces = run.pieces.items;
    if (text.len == 0 or pieces.len == 0) return false;
    const piece = run.out.list.items[pieces[pieces.len - 1]..];
    const k = &run.config.kramas[@intCast(krama)];
    if (k.len <= encoding.text_units) {
        if (!std.mem.eql(Run.Unit, piece, k.units[0..k.len])) return false;
    } else {
        var units: [32]Run.Unit = undefined;
        const len = Run.Encoding.lenOf(text);
        std.debug.assert(len <= units.len);
        Run.Encoding.write(&units, text);
        if (!std.mem.eql(Run.Unit, piece, units[0..len])) return false;
    }
    for (run.config.to.krama_texts[0..@intCast(krama)]) |earlier| {
        if (std.mem.eql(u8, earlier, text)) return false;
    }
    return true;
}

/// Writes `kramas` in the place of the last `count` texts that were written
fn replaceLastPieces(run: anytype, count: usize, kramas: []const i16) !void {
    const kept = run.pieces.items.len -| count;
    if (kept < run.pieces.items.len) {
        run.out.list.items.len = run.pieces.items[kept];
        run.pieces.items.len = kept;
    }
    for (kramas) |krama| try run.putKrama(krama);
}

/// Whether `prev` is what was read before the end of the match.
///
/// The letters read, not the input characters: the end of `prev` is compared with the krama of this
/// match (a Tamil-Extended ்ரு² (ृ) starts with the halant character but is no halant, a Sinhala ඟ
/// is ङ्ग), the rest with the characters before the match
fn wasRead(run: anytype, prev: []const i16, match_krama: []const i16, match_start: usize) bool {
    var before = matcher.charsBefore(run, match_start);
    var of_match = match_krama.len;
    var left = prev.len;
    while (left > 0) {
        left -= 1;
        const read = while (of_match > 0) {
            of_match -= 1;
            if (match_krama[of_match] >= 0) break match_krama[of_match];
        } else blk: {
            const c = before.next();
            if (c == encoding.end_of_text) return false;
            break :blk run.config.from.kramaOfChar(c);
        };
        if (read != prev[left]) return false;
    }
    return true;
}
