//! From Tamil-Extended: an aspirated / voiced consonant is the Tamil consonant + a superscript
//! number (க² is ख), and the writer puts the halant, the mAtrA and the Vedic svaras **before** the
//! superscript (க்² is ख्, கி⁴ is घि). So the superscript is read with the consonant before these.
//! (Going to it these are written before the superscript, see `moveBeforeSuperscript`.)
//!
//! (`run` is an `engine.Run`.)

const std = @import("std");
const encoding = @import("encoding.zig");
const Utf8 = encoding.Utf8;
const end_of_text = encoding.end_of_text;
const helpers = @import("helpers.zig");
const matcher = @import("matcher.zig");

/// The superscript at `pos` or after the Vedic svaras there, `null` if there is none. `pos` is moved
/// to it.
fn superscriptAfterSvaras(run: anytype, pos: *usize) ?u21 {
    const E = @TypeOf(run.*).Encoding;
    while (true) {
        const c = E.charAt(run.text, pos.*);
        if (!helpers.isVedicSvara(c)) return if (helpers.isSuperscript(c)) c else null;
        pos.* += E.charLen(c);
    }
}

/// Looks past a halant or mAtrA and Vedic svaras for a superscript which belongs to the match
/// `index` (which ends at `run.pos`):
///   `[halant | mAtrA | mAtrA mAtrA]? svara* superscript`
///
/// Examples: க்² (ख्), கி⁴ (घि), கொ⁴ (घो as ெ + ா), க॒॑⁴ (घ॒॑), க்॒² (ख्॒), கி॒⁴ (घि॒), ரு॒॑² (ऋ॒॑).
///
/// `run.pos` is not moved past the signs: the consonant with the superscript is written now, the
/// signs are read next, and the superscript is skipped when it is reached (`skipped_superscript`).
///
/// Returns the index in the map of the match with the superscript.
fn matchWithLaterSuperscript(run: anytype, index: u16) ?u16 {
    const E = @TypeOf(run.*).Encoding;
    const from = run.config.from;
    var pos = run.pos;
    const c = E.charAt(run.text, pos);
    if (c == from.halant_char) {
        pos += E.charLen(c);
    } else for (0..2) |_| {
        // up to two mAtrAs: the parts of one (கொ⁴ = க + ெ + ா + ⁴)
        const matra = E.charAt(run.text, pos);
        if (from.kramaKind(from.kramaOfChar(matra)) != .matra) break;
        pos += E.charLen(matra);
    }
    const has_sign = pos > run.pos;
    const superscript = superscriptAfterSvaras(run, &pos) orelse return null;
    // One that is still to be skipped is kept, unless it is behind `run.pos` already: in `க்²ரு॑²`
    // (`खृ॑`) the match `்ரு` was followed past the first `²` (see `walk`), and has only the
    // svara before the second one
    if (run.skipped_superscript) |skipped| if (has_sign or skipped >= run.pos) return null;
    if (pos == run.pos) return null;
    const with_superscript = from.map.longer(index, superscript);
    if (with_superscript == 0) return null;
    run.skipped_superscript = pos;
    return with_superscript;
}

/// The match `index` ends with a halant, or a halant + a letter, that cannot be continued (ல் and
/// ல்ர are the start of ல்ரி² ல்ரீ² (ऌ ॡ)), but the halant starts a mAtrA ending in a superscript
/// (்ரு² ்ரூ² ்ல்ரி² ்ல்ரீ²): stop the match before the halant, so ல்ரு² is read as ல + ்ரு² (लृ)
/// and ல்ல்ரி² as ல + ்ல்ரி² (लॢ, like க்ல்ரி² कॢ)
///
/// Returns the index in the map of the text before the halant, `run.pos` is then moved there
fn splitBeforeHalantMatra(run: anytype, index: u16) ?u16 {
    const E = @TypeOf(run.*).Encoding;
    const from = run.config.from;
    const text = from.map.entries[index].text;
    // the halant is the last char of the match, or the one before it
    var tail_start = text.len;
    for (0..2) |_| {
        if (tail_start == 0) return null;
        const c = Utf8.lastChar(text[0..tail_start]);
        tail_start -= Utf8.charLen(c);
        if (c == from.halant_char) break;
    } else return null;
    if (tail_start == 0) return null;
    const tail = text[tail_start..];
    // (the end of the match in the input can also have a skipped superscript in it)
    var before = matcher.charsBefore(run, run.pos);
    var left = tail;
    while (left.len != 0) {
        const c = Utf8.lastChar(left);
        if (before.next() != c) return null;
        left.len -= Utf8.charLen(c);
    }
    // the longest text from the halant up to the superscript (after Vedic svaras)
    var buffer: [96]u8 = undefined;
    var tail_text: std.ArrayList(u8) = .initBuffer(&buffer);
    tail_text.appendSliceAssumeCapacity(tail);
    var pos = run.pos;
    while (true) {
        const c = E.charAt(run.text, pos);
        if (c == end_of_text or c == encoding.invalid or helpers.isSuperscript(c)) break;
        const len = tail_text.items.len;
        appendChar(&tail_text, c);
        if (from.map.indexOf(tail_text.items) == null) {
            tail_text.items.len = len;
            break;
        }
        pos += E.charLen(c);
    }
    appendChar(&tail_text, superscriptAfterSvaras(run, &pos) orelse return null);
    const matra = from.map.indexOf(tail_text.items) orelse return null;
    const kramas = from.map.entries[matra].krama;
    if (kramas.len != 1 or from.kramaKind(kramas[0]) != .matra) return null;
    const head = from.map.indexOf(text[0..tail_start]) orelse return null;
    run.pos -= E.lenOf(tail);
    return head;
}

fn appendChar(list: *std.ArrayList(u8), c: u21) void {
    const len = std.unicode.utf8Encode(c, list.unusedCapacitySlice()) catch unreachable;
    list.items.len += len;
}

/// Follows the map from its text `first` to the longest text, and moves `run.pos` with it.
///
/// A superscript that was read with the match before (`skipped_superscript`) is skipped, so that
/// signs around it are read as one: in `க்⁴ரு²` (`ghR`) the `⁴` was read with the `க`, and this
/// reads `்`, skips the `⁴` and goes on with `ரு²`, the mAtrA `்ரு²` (`ृ`).
pub fn walk(run: anytype, first: u16) ?u16 {
    const E = @TypeOf(run.*).Encoding;
    const map = run.config.map;
    var index = first;
    while (true) {
        var next = E.charAt(run.text, run.pos);
        if (run.skipped_superscript != null and helpers.isSuperscript(next)) {
            // (another one continues the match, like the last `²` of `்ரு²`)
            if (run.skipped_superscript != run.pos) {
                index = map.longer(index, next);
                if (index == 0) return null;
            }
            run.pos += E.charLen(next);
            next = E.charAt(run.text, run.pos);
        }
        if (!map.entries[index].hasLonger()) return index;
        if (matchWithLaterSuperscript(run, index)) |with_superscript| return with_superscript;
        if (next == end_of_text) return index;
        const longer = map.longer(index, next);
        if (longer == 0) return splitBeforeHalantMatra(run, index) orelse index;
        index = longer;
        run.pos += E.charLen(next);
    }
}
