//! The two encodings that the engine reads and writes: UTF-8, and UTF-16 for the languages whose
//! strings are UTF-16 (JavaScript in the WebAssembly build). For those a transliteration in UTF-8
//! would be converted twice, which costs more than the transliteration.

const std = @import("std");
const Allocator = std.mem.Allocator;
const scripts = @import("../scripts.zig");
const Script = scripts.Script;
const data = @import("../script_data/data.zig");
const ScriptData = data.ScriptData;
const decode = @import("../script_data/decode.zig");
const usual_chars = @import("../script_data/usual_chars.zig");
const Block = usual_chars.Block;
const isSuperscript = @import("helpers.zig").isSuperscript;

/// What is read at the end of a text. Like `invalid` it is not a code point, so no character of the
/// script data is equal to it.
pub const end_of_text: u21 = data.no_char - 1;
/// What is read where a text is not valid UTF-8
pub const invalid: u21 = data.no_char - 2;

/// The units of a text that are stored in place (and written with one store)
pub const text_units = 8;

/// A krama as it is written, in UTF-8 or UTF-16. (Also the text that joins the items.)
pub fn Krama(comptime Unit: type) type {
    return struct {
        /// The text, then zeros
        units: [text_units]Unit align(8),
        /// The length of the text, more than `text_units` if it is not in `units`
        len: u8,
        /// `len`, or `not_usual` if the loop of the usual characters has to look at it: the text is
        /// not in `units`, or ends with a superscript
        usual_len: u8,
        /// The text ends with a Tamil-Extended superscript
        ends_with_superscript: bool,
        /// After a vyanjana: the krama whose text this is or ends with (of a svara its mAtrA), and
        /// whether the joiner is before it
        written: u8 = 0,
        has_joiner: bool = false,

        pub const not_usual = std.math.maxInt(u8);
    };
}

/// The kramas of a script on their own, and from `after_vyanjana` on as they are written after a
/// vyanjana that still needs its joiner (the inherent vowel from a brahmic script, the halant to
/// one): the joiner and the krama, or of a vowel its mAtrA. Both start with the kramas, and have the
/// ASCII characters as they are copied from `first_copied` on.
pub fn KramaTable(comptime Unit: type) type {
    return [2 * usual_chars.after_vyanjana]Krama(Unit);
}
const after_vyanjana = usual_chars.after_vyanjana;
const first_copied = usual_chars.first_copied;

/// A character of the input of the loop of the usual ones: its index in `UsualChars.items` and its
/// length
pub const UsualChar = struct {
    index: usize,
    len: usize,

    /// (The length is not used, one that every character can have is faster.)
    pub const end: UsualChar = .{ .index = usual_chars.no_index, .len = 1 };
};

/// The krama with the text of `parts` together
pub fn kramaOf(comptime E: type, parts: []const []const u8) Krama(E.Unit) {
    var units: [text_units]E.Unit = @splat(0);
    var len: usize = 0;
    for (parts) |part| {
        const part_len = E.lenOf(part);
        if (len + part_len <= text_units) E.write(units[len..], part);
        len += part_len;
    }
    const is_superscript = isSuperscript(Utf8.lastChar(parts[parts.len - 1]));
    return .{
        .units = units,
        .len = @intCast(len),
        .usual_len = if (len > text_units or is_superscript) Krama(E.Unit).not_usual else @intCast(len),
        .ends_with_superscript = is_superscript,
    };
}

/// The kramas of each script in an encoding, made when a script is written for the first time
fn Kramas(comptime E: type) type {
    return struct {
        const Table = KramaTable(E.Unit);
        var tables: [scripts.count]Table = undefined;
        var ready: [scripts.count]decode.Ready = @splat(.init(false));

        inline fn get(script: *const ScriptData) *const Table {
            const index = @backingInt(script.script);
            if (!ready[index].load(.acquire)) decode.once(&ready[index], make, .{ &tables[index], script });
            return &tables[index];
        }

        fn make(table: *Table, script: *const ScriptData) void {
            const joiner = script.krama_texts[if (script.is_brahmic) data.krama_halant else data.krama_schwa];
            const alone = table[0..after_vyanjana];
            const after = table[after_vyanjana..];
            for (script.krama_texts, 0..) |text, i| {
                alone[i] = kramaOf(E, &.{text});
                const kind: data.ListKind = .ofKrama(@intCast(i));
                var written = i;
                var has_joiner = true;
                if (script.is_brahmic and kind == .svara) {
                    // In the order of the kramas a svara is at an odd index `i`, its mAtrA at `i + 1`.
                    // Where a script writes the short and the long vowel the same (Devanagari has one
                    // letter for `e` and `E`), it is the one of the vowel before, at `i - 1`.
                    const is_same = i >= 3 and std.mem.eql(u8, text, script.krama_texts[i - 2]);
                    written = if (is_same) i - 1 else i + 1;
                    has_joiner = false;
                } else if (!script.is_brahmic and (kind == .matra or i == data.krama_halant)) {
                    has_joiner = false;
                }
                setAfter(&after[i], joiner, script.krama_texts[written], written, has_joiner);
            }
            for (0..0x80) |c| {
                const text: []const u8 = &.{@intCast(c)};
                alone[first_copied + c] = kramaOf(E, &.{text});
                setAfter(&after[first_copied + c], joiner, text, first_copied + c, true);
            }
        }

        fn setAfter(krama: *Krama(E.Unit), joiner: []const u8, text: []const u8, written: usize, has_joiner: bool) void {
            krama.* = kramaOf(E, if (has_joiner) &.{ joiner, text } else &.{text});
            krama.written = @intCast(written);
            krama.has_joiner = has_joiner;
        }
    };
}

pub const Utf8 = struct {
    pub const Unit = u8;

    /// Units to allocate for the output of an input of `len` units, so that it rarely has to grow
    pub fn capacityFor(len: usize, from: *const ScriptData, to: *const ScriptData) usize {
        // ASCII to 3 bytes, or 3 to 4 bytes (or to a letter and its inherent vowel)
        return len +| if (!from.is_brahmic and to.is_brahmic) len *| 2 else len / 2;
    }

    /// The character at `pos`, `end_of_text` at the end and `invalid` if it is not valid UTF-8 (only
    /// bytes of the text are read)
    pub inline fn charAt(text: []const u8, pos: usize) u21 {
        if (pos >= text.len) return end_of_text;
        return if (text[pos] < 0x80) text[pos] else charOfBytes(text[pos..]);
    }

    fn charOfBytes(bytes: []const u8) u21 {
        const first = bytes[0];
        const len: usize = if (first < 0xe0) 2 else if (first < 0xf0) 3 else 4;
        // (`0xc0` and `0xc1` would be the first byte of ASCII characters)
        if (first < 0xc2 or first > 0xf4 or bytes.len < len) return invalid;
        var c: u21 = first & (@as(u8, 0x7f) >> @intCast(len));
        for (bytes[1..len]) |byte| {
            if (byte & 0xc0 != 0x80) return invalid;
            c = (c << 6) | (byte & 0x3f);
        }
        return switch (len) {
            2 => c,
            3 => if (c < 0x800 or c >> 11 == 0xd800 >> 11) invalid else c,
            else => if (c < 0x10000 or c > 0x10ffff) invalid else c,
        };
    }

    pub fn lastChar(text: []const u8) u21 {
        return if (text.len == 0) end_of_text else charAt(text, lastCharStart(text));
    }

    /// Start index of the last codepoint in non-empty valid UTF-8 `text`
    pub inline fn lastCharStart(text: []const u8) usize {
        var i = text.len - 1;
        while (i > 0 and text[i] & 0xc0 == 0x80) i -= 1;
        return i;
    }

    /// Decodes `text` if it consists of exactly one valid UTF-8 codepoint, else `null`
    pub fn singleChar(text: []const u8) ?u21 {
        if (text.len == 0 or lastCharStart(text) != 0) return null;
        return charAt(text, 0);
    }

    /// Encodes a valid codepoint into `buf` and returns the written slice
    pub inline fn encode(c: u21, buf: *[4]u8) []const u8 {
        return buf[0 .. std.unicode.utf8Encode(c, buf) catch unreachable];
    }

    /// (`1` for what is not a character)
    pub inline fn charLen(c: u21) usize {
        return if (c < 0x80) 1 else if (c < 0x800) 2 else if (c < 0x10000) 3 else 4;
    }

    pub fn lenOf(text: []const u8) usize {
        return text.len;
    }

    /// Writes `text` to the start of `units`
    pub fn write(units: []u8, text: []const u8) void {
        @memcpy(units[0..text.len], text);
    }

    /// The character at `pos` for the loop of the usual ones, `UsualChar.end` at the end
    pub inline fn usualChar(text: []const u8, pos: usize, block: Block) UsualChar {
        // (one result whose fields are set, and not several `return`s: LLVM keeps these in memory)
        var char: UsualChar = undefined;
        if (pos + 4 <= text.len) {
            @branchHint(.likely);
            setUsualChar(&char, std.mem.readInt(u32, text[pos..][0..4], .little), block);
        } else {
            const last = lastUsualChar(text, pos, block);
            char.index = last.index;
            char.len = last.len;
        }
        return char;
    }

    /// - `bytes`: the 4 bytes of a text from the character on, the first one is the lowest
    inline fn setUsualChar(char: *UsualChar, bytes: u32, block: Block) void {
        // (branches: the next character is read before it is known how long this one is)
        const in_block = bytes ^ block.key;
        if (in_block & Block.key_mask == Block.is_in) {
            // bit 6 of the character is the lowest bit of its second byte, bits 0 to 5 are the ones
            // of its third, where `is_in` is bit 7
            char.index = ((in_block >> 2) | (in_block >> 16)) & 0xff;
            char.len = 3;
        } else {
            const first = bytes & 0xff;
            char.index = if (first < 0x80) first else usual_chars.no_index;
            char.len = 1;
        }
    }

    noinline fn lastUsualChar(text: []const u8, pos: usize, block: Block) UsualChar {
        @branchHint(.cold);
        if (pos >= text.len) return .end;
        var bytes: u32 = 0;
        for (text[pos..], 0..) |byte, i| bytes |= @as(u32, byte) << @intCast(8 * i);
        var char: UsualChar = undefined;
        setUsualChar(&char, bytes, block);
        return char;
    }

    pub inline fn kramas(script: *const ScriptData) *const KramaTable(u8) {
        return Kramas(Utf8).get(script);
    }
};

/// UTF-16 as the languages with such strings have it: a surrogate without its other half is read
/// (and written) as U+FFFD.
pub const Utf16 = struct {
    pub const Unit = u16;

    pub fn capacityFor(len: usize, _: *const ScriptData, to: *const ScriptData) usize {
        // a character of a script outside the BMP (its halant too) is two units
        if (to.halant_char > 0xffff and to.halant_char != data.no_char) return len *| 2;
        // (a very long text can still grow: the memory of a WASM module is 4 GB)
        return len +| @min(len / 4, 1 << 20);
    }

    pub inline fn charAt(text: []const u16, pos: usize) u21 {
        if (pos >= text.len) return end_of_text;
        const unit = text[pos];
        return if (unit >> 11 != 0xd800 >> 11) unit else charOfPair(text[pos..]);
    }

    fn charOfPair(units: []const u16) u21 {
        const is_pair = units.len > 1 and units[0] < 0xdc00 and units[1] >> 10 == 0xdc00 >> 10;
        if (!is_pair) return std.unicode.replacement_character;
        return 0x10000 + ((@as(u21, units[0] & 0x3ff) << 10) | (units[1] & 0x3ff));
    }

    pub fn lastChar(text: []const u16) u21 {
        if (text.len == 0) return end_of_text;
        const last = text.len - 1;
        const is_pair = last > 0 and text[last] >> 10 == 0xdc00 >> 10 and text[last - 1] >> 10 == 0xd800 >> 10;
        return charAt(text, if (is_pair) last - 1 else last);
    }

    pub inline fn charLen(c: u21) usize {
        return if (c >= 0x10000 and c < 0x110000) 2 else 1;
    }

    pub fn lenOf(text: []const u8) usize {
        var len: usize = 0;
        for (text) |byte| {
            // one for each first byte, two for the one of a surrogate pair
            len += @intFromBool(byte & 0xc0 != 0x80);
            len += @intFromBool(byte >= 0xf0);
        }
        return len;
    }

    /// (`text` is valid: of the script data, or made from a character)
    pub fn write(units: []u16, text: []const u8) void {
        var pos: usize = 0;
        var len: usize = 0;
        while (pos < text.len) {
            const c = Utf8.charAt(text, pos);
            pos += Utf8.charLen(c);
            if (c < 0x10000) {
                units[len] = @intCast(c);
                len += 1;
            } else {
                units[len] = @intCast(0xd800 + ((c - 0x10000) >> 10));
                units[len + 1] = @intCast(0xdc00 + (c & 0x3ff));
                len += 2;
            }
        }
    }

    pub inline fn usualChar(text: []const u16, pos: usize, block: Block) UsualChar {
        if (pos >= text.len) {
            @branchHint(.cold);
            return .end;
        }
        const unit: usize = text[pos];
        return .{
            .index = if (unit >> 7 == block.id) 0x80 | (unit & 0x7f) else if (unit < 0x80) unit else usual_chars.no_index,
            .len = 1,
        };
    }

    pub inline fn kramas(script: *const ScriptData) *const KramaTable(u16) {
        return Kramas(Utf16).get(script);
    }
};

/// The output: a list that can start in memory which is not of the allocator (on the stack)
pub fn Output(comptime Unit: type) type {
    return struct {
        gpa: Allocator,
        list: std.ArrayList(Unit) = .empty,
        /// where the list is as long as it did not grow, if it is not of `gpa`
        buffer: ?[*]Unit = null,

        const Self = @This();

        pub fn initBuffer(gpa: Allocator, buffer: []Unit) Self {
            return .{ .gpa = gpa, .list = .initBuffer(buffer), .buffer = buffer.ptr };
        }

        pub fn deinit(out: *Self) void {
            if (!out.isInBuffer()) out.list.deinit(out.gpa);
        }

        fn isInBuffer(out: *const Self) bool {
            return out.buffer == out.list.items.ptr;
        }

        /// The text in memory of the caller. (Nothing of the output is left.)
        pub fn toOwned(out: *Self) Allocator.Error![]Unit {
            if (out.isInBuffer()) return out.gpa.dupe(Unit, out.list.items);
            return out.list.toOwnedSlice(out.gpa);
        }

        pub inline fn reserve(out: *Self, count: usize) Allocator.Error!void {
            if (out.list.capacity - out.list.items.len < count) try out.grow(count);
        }

        noinline fn grow(out: *Self, count: usize) Allocator.Error!void {
            @branchHint(.cold);
            if (!out.isInBuffer()) return out.list.ensureUnusedCapacity(out.gpa, count);
            var list: std.ArrayList(Unit) = try .initCapacity(out.gpa, 2 * out.list.capacity + count);
            list.appendSliceAssumeCapacity(out.list.items);
            out.list = list;
        }
    };
}

const testing = std.testing;

test "UTF-8 is read like the standard library reads it" {
    var prng: std.Random.DefaultPrng = .init(1);
    const random = prng.random();
    // (bytes around the limits of each length come up often)
    const bytes = [_]u8{ 0x00, 0x41, 0x7f, 0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xa4, 0xbf, 0xc0, 0xc1, 0xc2, 0xdf, 0xe0, 0xe1, 0xec, 0xed, 0xee, 0xef, 0xf0, 0xf1, 0xf3, 0xf4, 0xf5, 0xff };
    for (0..200_000) |_| {
        var buffer: [4]u8 = undefined;
        for (&buffer) |*byte| byte.* = bytes[random.uintLessThan(usize, bytes.len)];
        const text = buffer[0..random.intRangeAtMost(usize, 1, 4)];
        const expected: u21 = blk: {
            const len = std.unicode.utf8ByteSequenceLength(text[0]) catch break :blk invalid;
            if (len > text.len) break :blk invalid;
            break :blk std.unicode.utf8Decode(text[0..len]) catch invalid;
        };
        try testing.expectEqual(expected, Utf8.charAt(text, 0));
        // the loop of the usual characters takes only valid ones
        const block: Block = .of(0x900 >> 7);
        const usual = Utf8.usualChar(text, 0, block);
        const index: usize = if (expected < 0x80) expected else if (expected >> 7 == block.id) 0x80 | (expected & 0x7f) else usual_chars.no_index;
        try testing.expectEqual(index, usual.index);
        if (index != usual_chars.no_index) try testing.expectEqual(Utf8.charLen(expected), usual.len);
    }
    try testing.expectEqual(end_of_text, Utf8.charAt("", 0));
}

test "UTF-16" {
    const text = "क𑀓a";
    var units: [4]u16 = undefined;
    try testing.expectEqual(units.len, Utf16.lenOf(text));
    Utf16.write(&units, text);
    try testing.expectEqualSlices(u16, std.unicode.utf8ToUtf16LeStringLiteral(text), &units);
    try testing.expectEqual('𑀓', Utf16.charAt(&units, 1));
    try testing.expectEqual('𑀓', Utf16.lastChar(units[0..3]));
    // a surrogate without its other half
    try testing.expectEqual(0xfffd, Utf16.charAt(units[0..2], 1));
    try testing.expectEqual(0xfffd, Utf16.charAt(&units, 2));
    try testing.expectEqual(0xfffd, Utf16.lastChar(units[2..3]));
}
