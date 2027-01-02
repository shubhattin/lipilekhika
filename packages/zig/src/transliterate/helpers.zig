const std = @import("std");
const Script = @import("../scripts.zig").Script;
const data = @import("../script_data/data.zig");
const ListKind = data.ListKind;
const ScriptData = data.ScriptData;
const alphabetic = @import("../generated/alphabetic.zig");

/// Length of the common byte prefix of `a` and `b`, compared 8 bytes at a time
pub inline fn commonPrefixLen(a: []const u8, b: []const u8) usize {
    const len = @min(a.len, b.len);
    var i: usize = 0;
    while (i + 8 <= len) : (i += 8) {
        const diff = std.mem.readInt(u64, a[i..][0..8], .little) ^ std.mem.readInt(u64, b[i..][0..8], .little);
        if (diff != 0) return i + @ctz(diff) / 8;
    }
    while (i < len and a[i] == b[i]) i += 1;
    return i;
}

/// Copies `source` to the start of `destination`, without a call for the short texts of a key
pub inline fn copyShort(destination: [*]u8, source: []const u8) void {
    switch (source.len) {
        0 => {},
        1 => destination[0] = source[0],
        2, 3 => copyEnds(2, destination, source),
        4...7 => copyEnds(4, destination, source),
        8...16 => copyEnds(8, destination, source),
        else => @memcpy(destination, source),
    }
}

/// The first and the last `size` bytes, which are all of them
inline fn copyEnds(comptime size: usize, destination: [*]u8, source: []const u8) void {
    const first = source[0..size].*;
    const last = source[source.len - size ..][0..size].*;
    destination[0..size].* = first;
    destination[source.len - size ..][0..size].* = last;
}

/// The last (at most 3) items read, in one integer: a `Checkpoint` has room for it in its 8 bytes
///
///   bits 12..14: how many there are, typing clears the external context when it is 0
///   bits 8..12, 4..8, 0..4: an item each, the last one in the lowest bits: its `ListKind`, and
///   `nuqta_bit`
pub const PrevItems = packed struct(u16) {
    bits: u16 = 0,

    const kind_mask = 0x7;
    const nuqta_bit = 0x8;
    const item_bits = 4;
    const vyanjana = @backingInt(ListKind.vyanjana);
    const count_shift = 12;

    /// How many there are. Typing: if this is 0, the external context can be cleared
    pub fn count(prev: PrevItems) usize {
        return prev.bits >> count_shift;
    }

    pub fn clear(prev: *PrevItems) void {
        prev.bits = 0;
    }

    pub fn push(prev: *PrevItems, kind: ListKind, is_nuqta: bool) void {
        const item = @as(u16, @backingInt(kind)) | @as(u16, if (is_nuqta) nuqta_bit else 0);
        const new_count: u16 = @min((prev.bits >> count_shift) + 1, 3);
        prev.bits = (new_count << count_shift) | ((prev.bits << item_bits) & 0xfff) | item;
    }

    pub fn lastIsVyanjana(prev: PrevItems) bool {
        return prev.bits & kind_mask == vyanjana;
    }

    /// The last item is a vyanjana, or a vyanjana followed by a nuqta (eg. क़ = क + ़).
    ///
    /// Unlike `lastIsVyanjana`: a mAtrA goes with a vyanjana right before it, an inherent vowel or
    /// a halant that is written later also with one that has a nuqta.
    pub fn endsWithVyanjana(prev: PrevItems) bool {
        return prev.lastIsVyanjana() or
            prev.bits & ((kind_mask << item_bits) | nuqta_bit) == (vyanjana << item_bits) | nuqta_bit;
    }

    /// Clears them if they are a vyanjana (+ nuqta) + mAtrA: the syllable is complete
    pub fn clearIfSyllable(prev: *PrevItems) void {
        const is_matra = prev.bits & kind_mask == @backingInt(ListKind.matra);
        if (is_matra and endsWithVyanjana(.{ .bits = prev.bits >> item_bits })) prev.clear();
    }
};

/// A Tamil-Extended superscript number: ² ³ ⁴
pub fn isSuperscript(c: u21) bool {
    return c == '²' or c == '³' or c == '⁴';
}

/// ॒ ॑ ᳚ ᳛
pub fn isVedicSvara(c: u21) bool {
    return c == 0x0952 or c == 0x0951 or c == 0x1cda or c == 0x1cdb;
}

/// What a key is typed as, `null` if it is that key itself: the keys of the Vedic svaras in
/// Tamil-Extended.
///
/// `x` -> `kSh` (क्ष) is a key in the typing data of each script, so that its `k` does not join
/// the key before it. Normal has no typing data.
pub fn typingAlias(key: u21, script: Script) ?[]const u8 {
    return switch (script) {
        .normal => if (key == 'x') "kSh" else null,
        .tamil_extended => if (key == '_') "↓" else if (key == '\'') "↑" else null,
        else => null,
    };
}

/// ZERO WIDTH JOINER: asks for a conjunct / half form, eg. क्‍ष (shown as the half क्)
pub const zwj = 0x200d;
/// ZERO WIDTH NON-JOINER: asks for no conjunct, eg. क्‌ष (shown with the visible halant)
pub const zwnj = 0x200c;

/// A Combining Diacritical Mark (U+0300 - U+036F), the marks of decomposed Latin letters
/// (ā as a + U+0304, ḥ as h + U+0323)
pub fn isLatinCombiningMark(c: u21) bool {
    return c >= 0x0300 and c <= 0x036f;
}

/// A character of a word: a letter (Unicode `Alphabetic`) or a Latin combining mark
pub fn isInWord(c: u21) bool {
    if (c < 0x80) return std.ascii.isAlphabetic(@intCast(c));
    return isLatinCombiningMark(c) or isAlphabetic(c);
}

/// The ranges of `alphabetic.zig` as the lengths of the gaps and ranges in turn, in LEB128: 1.5 KB
/// instead of 6
const alphabetic_lengths = blk: {
    @setEvalBranchQuota(100_000);
    var bytes: [alphabetic.ranges.len * 6]u8 = undefined;
    var len: usize = 0;
    var at: u32 = 0;
    for (alphabetic.ranges) |range| for ([2]u32{ range[0], range[1] + 1 }) |border| {
        var value = border - at;
        at = border;
        while (value >= 0x80) : (value >>= 7) {
            bytes[len] = (value & 0x7f) | 0x80;
            len += 1;
        }
        bytes[len] = value;
        len += 1;
    };
    break :blk bytes[0..len].*;
};

/// (reads the ranges up to it: it is only asked for a letter before ॐ, or the last key of a word)
fn isAlphabetic(c: u21) bool {
    var at: u32 = 0;
    var is_in_range = false;
    var value: u32 = 0;
    var shift: u5 = 0;
    for (alphabetic_lengths) |byte| {
        value |= @as(u32, byte & 0x7f) << shift;
        shift += 7;
        if (byte & 0x80 != 0) continue;
        at += value;
        if (c < at) return is_in_range;
        is_in_range = !is_in_range;
        value = 0;
        shift = 0;
    }
    return false;
}

/// Between two romanizations, one of them a standard scheme, ॐ is read only at the start of a
/// word (there is no vyanjana context to tell `logoṃ` लोगों from ॐ). Normal and Romanized are kept
/// as they were.
pub fn isOmOnlyAtWordStart(from: *const ScriptData, to: *const ScriptData) bool {
    return !from.is_brahmic and !to.is_brahmic and (isStandardScheme(from) or isStandardScheme(to));
}

fn isStandardScheme(script: *const ScriptData) bool {
    return switch (script.script) {
        .slp1, .harvard_kyoto, .itrans, .iast => true,
        else => false,
    };
}

const testing = std.testing;

test "alphabetic" {
    var range: usize = 0;
    for (0..0x110000) |c| {
        while (range < alphabetic.ranges.len and c > alphabetic.ranges[range][1]) range += 1;
        const expected = range < alphabetic.ranges.len and c >= alphabetic.ranges[range][0];
        // (every character is slow in Debug)
        if (c % 7 != 0 and c > 0x3000) continue;
        try testing.expectEqual(expected, isAlphabetic(@intCast(c)));
    }
    try testing.expect(isInWord('a') and isInWord('ā') and isInWord('क') and isInWord(0x0304));
    try testing.expect(!isInWord(' ') and !isInWord('1') and !isInWord('।'));
}

test "common prefix" {
    try testing.expectEqual(0, commonPrefixLen("", "abc"));
    try testing.expectEqual(3, commonPrefixLen("abc", "abcd"));
    try testing.expectEqual(9, commonPrefixLen("012345678x", "012345678y"));
    try testing.expectEqual(5, commonPrefixLen("01234x6789", "01234y6789"));
}

test "previous items" {
    var prev: PrevItems = .{};
    prev.push(.vyanjana, false);
    try testing.expect(prev.lastIsVyanjana() and prev.endsWithVyanjana());
    prev.push(.none, true);
    try testing.expect(!prev.lastIsVyanjana() and prev.endsWithVyanjana());
    prev.push(.matra, false);
    try testing.expectEqual(3, prev.count());
    prev.push(.matra, false);
    try testing.expectEqual(3, prev.count());
    prev.clearIfSyllable();
    try testing.expectEqual(3, prev.count());
    prev.clear();
    prev.push(.vyanjana, false);
    prev.push(.none, true);
    prev.push(.matra, false);
    prev.clearIfSyllable();
    try testing.expectEqual(0, prev.count());
}
