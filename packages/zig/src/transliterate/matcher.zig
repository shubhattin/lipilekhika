//! Step 1 of the transliteration: the entry of the text to krama map to read at a position.
//!
//! The map holds the texts of more than one character (and the ones that do not map to a single
//! krama entry). Every entry has the characters that can continue it, `match` follows them to the
//! longest text. It does not back out of a longer text, the few cases where the longest text is not
//! the one to read are handled here by name.
//!
//! (`run` is an `engine.Run`.)

const std = @import("std");
const data = @import("../script_data/data.zig");
const ListKind = data.ListKind;
const Map = data.Map;
const encoding = @import("encoding.zig");
const Utf8 = encoding.Utf8;
const end_of_text = encoding.end_of_text;
const helpers = @import("helpers.zig");
const tamil_ext = @import("tamil_ext.zig");

/// The characters before a position, the last one first
fn CharsBefore(comptime E: type) type {
    return struct {
        text: []const E.Unit,

        /// (`end_of_text` at the start of the text)
        pub fn next(chars: *@This()) u21 {
            const c = E.lastChar(chars.text);
            if (c != end_of_text) chars.text.len -= E.charLen(c);
            return c;
        }
    };
}

/// (they were read: they are valid)
pub fn charsBefore(run: anytype, end: usize) CharsBefore(@TypeOf(run.*).Encoding) {
    return .{ .text = run.text[0..end] };
}

fn lastCharStart(text: []const u8) usize {
    return text.len - Utf8.charLen(Utf8.lastChar(text));
}

/// The entry of the text of `parts` together
fn indexOfParts(map: *const Map, parts: []const []const u8) ?u16 {
    var buffer: [64]u8 = undefined;
    var len: usize = 0;
    for (parts) |part| {
        @memcpy(buffer[len..][0..part.len], part);
        len += part.len;
    }
    return map.indexOf(buffer[0..len]);
}

/// The text of a character that was read
fn textOf(c: u21, buffer: *[4]u8) []const u8 {
    return buffer[0 .. std.unicode.utf8Encode(c, buffer) catch unreachable];
}

/// Decomposed (NFD) text: a letter is its base + combining marks (ī is i + U+0304), and the base can
/// continue the letter before it (a + i is ai, k + h is kh). When the match `text` cannot take the
/// `mark` after it but its last letter can, the match stops before that letter: kaī is k a ī (कई),
/// not kai + U+0304
///
/// Returns the index in the map of the match without its last letter
fn splitBeforeMark(map: *const Map, text: []const u8, mark: u21) ?u16 {
    const last = lastCharStart(text);
    const head = map.indexOf(text[0..last]) orelse return null;
    if (!map.entries[head].isFullyRead()) return null;
    var buffer: [4]u8 = undefined;
    _ = indexOfParts(map, &.{ text[last..], textOf(mark, &buffer) }) orelse return null;
    return head;
}

/// ॐ inside a word (after a letter) is read as the letters of its text, the longest part of it which
/// is read: IAST logoṃ is लोगों, SLP1 jAUM जाऊं (to a brahmic script the same is done after a
/// vyanjana)
fn splitOm(map: *const Map, om: []const u8) ?u16 {
    var part = om;
    while (true) {
        part = part[0..lastCharStart(part)];
        if (part.len == 0) return null;
        const index = map.indexOf(part) orelse continue;
        if (map.entries[index].isFullyRead()) return index;
    }
}

/// Whether the text before `start` is a syllable that a sign written as a dead consonant (the Tamil
/// anusvAra ம், see `dead_consonant_sign`) can go with: a vyanjana (with its inherent vowel), a svara
/// or a mAtrA, looking past Vedic svaras. Else (the start of a word, after a halant, a digit or a
/// sign) it is the consonant + halant (ஸாத்ம்ய -> सात्म्य, not सात्ंय).
fn signHasBase(run: anytype, start: usize) bool {
    const from = run.config.from;
    var before = charsBefore(run, start);
    var prev = before.next();
    while (helpers.isVedicSvara(prev)) prev = before.next();
    if (prev == end_of_text) return false;
    var krama = from.kramaOfChar(prev);
    const first = before.next();
    if (krama == -1 and first != end_of_text) {
        // a vowel sign or vowel written as its parts (ௌ as ெ + ௗ): the text of the last two
        var buffers: [2][4]u8 = undefined;
        if (indexOfParts(&from.map, &.{ textOf(first, &buffers[0]), textOf(prev, &buffers[1]) })) |parts| {
            const kramas = from.map.entries[parts].krama;
            if (kramas.len != 0) krama = kramas[kramas.len - 1];
        }
    }
    return switch (from.kramaKind(krama)) {
        .none, .anya => false,
        else => true,
    };
}

/// After a vyanjana, a match that starts with a vowel and then becomes something else (`kAUM`: `A`
/// `AU` `AUM` = ॐ) is read only up to that vowel.
///
/// Only for a match without a single krama, or ॐ (`0`): no other one is past a vowel and something
/// else (see the test).
///
/// - `text`: of the match
fn retractToVowel(run: anytype, text: []const u8) ?u16 {
    const map = run.config.map;
    var pos: usize = 0;
    var c = Utf8.charAt(text, pos);
    var index = map.chars.get(c);
    var vowel: ?u16 = null;
    while (true) {
        const entry = &map.entries[index];
        const kind: ListKind = if (entry.singleKrama()) |krama| run.config.to.kramaKind(krama) else .none;
        if (kind == .svara or kind == .matra) {
            vowel = index;
        } else if (vowel != null and entry.has_krama) {
            return vowel;
        }
        pos += Utf8.charLen(c);
        c = Utf8.charAt(text, pos);
        index = map.longer(index, c);
        if (index == 0) return null;
    }
}

/// From an `other` script: the entry to read when the longest match `index` from `start` on, of
/// several characters, is not the one
fn shortenMatch(run: anytype, index: u16, start: usize) ?u16 {
    const config = run.config;
    const map = config.map;
    const entry = &map.entries[index];
    const krama = entry.singleKrama();
    if ((krama == null or krama.? <= data.krama_om) and config.mode == .other_to_brahmic and
        run.prev.endsWithVyanjana())
    {
        if (retractToVowel(run, entry.text)) |vowel| return vowel;
    }
    const next = @TypeOf(run.*).Encoding.charAt(run.text, run.pos);
    if (helpers.isLatinCombiningMark(next)) {
        if (splitBeforeMark(map, entry.text, next)) |head| return head;
    }
    if (krama == data.krama_om and helpers.isOmOnlyAtWordStart(config.from, config.to)) {
        var before = charsBefore(run, start);
        const prev = before.next();
        if (if (prev == end_of_text) run.starts_in_word else helpers.isInWord(prev)) {
            // (the next key can change where it is split, see `Run.canResume`)
            run.is_om_split_at_end = next == end_of_text;
            return splitOm(map, entry.text);
        }
    }
    return null;
}

/// Step 1: the entry of the map to read, `run.pos` is moved to the end of its text.
///
/// - `first`: the entry of the first character, which starts at `start` (`run.pos` is after it)
///
/// Returns `null` if only the first character is read (in Step 2)
pub inline fn match(run: anytype, first: u16, start: usize) ?u16 {
    const E = @TypeOf(run.*).Encoding;
    const map = run.config.map;
    const from = run.config.from;
    const first_end = run.pos;
    var index = first;
    if (run.config.isFromTamilExt()) {
        index = tamil_ext.walk(run, first) orelse {
            run.pos = first_end;
            return null;
        };
    } else while (map.entries[index].hasLonger()) {
        const c = E.charAt(run.text, run.pos);
        if (c == end_of_text) break;
        const next = map.longer(index, c);
        if (next == 0) break;
        index = next;
        run.pos += E.charLen(c);
    }
    if (from.is_brahmic) {
        // (a sign written as a dead consonant (Tamil anusvAra ம்) with no syllable to go with, at the
        // start of a word or after a halant: only the consonant is read, the halant next)
        if (index != 0 and index == from.dead_consonant_sign and !signHasBase(run, start)) {
            run.pos = first_end;
            return null;
        }
    } else if (run.pos != first_end) {
        if (shortenMatch(run, index, start)) |shorter| {
            run.pos = start + E.lenOf(map.entries[shorter].text);
            return shorter;
        }
    }
    return index;
}

/// Whether the character `c`, which was just read, is not read by itself but starts a longer text
/// that is. The Sinhala ZWJ + al-lakuna `‍්` is a halant, while the ZWJ by itself is a custom script
/// character.
pub fn isOnlyReadInLongerText(run: anytype, c: u21) bool {
    const E = @TypeOf(run.*).Encoding;
    const from = run.config.from;
    if (from.kramaOfChar(c) != -1) return false;
    var buffer: [4]u8 = undefined;
    var index = from.map.indexOf(textOf(c, &buffer)) orelse return false;
    var pos = run.pos;
    var is_first = true;
    while (true) {
        const entry = &from.map.entries[index];
        if (entry.has_krama and entry.hasOutput()) return !is_first;
        is_first = false;
        const next = E.charAt(run.text, pos);
        index = from.map.longer(index, next);
        if (index == 0) return false;
        pos += E.charLen(next);
    }
}
