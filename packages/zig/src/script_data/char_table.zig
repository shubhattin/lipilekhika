const std = @import("std");

const block_bits = 7;
const block_size = 1 << block_bits;

/// Not present in a `CharIndexTable`
pub const empty: u16 = std.math.maxInt(u16);
/// A blank space or punctuation, copied as it is
pub const skip_char_tag: u16 = empty - 1;
/// Tag bit (of a value below `skip_char_tag`): the low 15 bits are the index of a krama text and
/// not of an entry of the map
pub const direct_krama_flag: u16 = 1 << 15;

pub const OtherChar = struct { c: u21, value: u16 };

/// Dense `char -> u16` lookup: a table each for ASCII and the block of the script (128 code
/// points), the few other characters are searched.
pub const CharIndexTable = struct {
    ascii: [block_size]u16,
    block: [block_size]u16,
    /// `code point >> 7` of the block
    block_id: u32,
    others: []OtherChar,

    /// - `block`: the first code point of the block of the script
    /// - `others`: room for the characters outside of the two tables. It is a list that grows at
    ///   the end of a pool, `others.len` of the table is what is used of it.
    pub fn init(table: *CharIndexTable, block: u32, others: []OtherChar) void {
        table.* = .{
            .ascii = @splat(empty),
            .block = @splat(empty),
            .block_id = block >> block_bits,
            .others = others[0..0],
        };
    }

    /// Sets the value of `c`, the first one set is kept. (There is room after `others`.)
    pub fn add(table: *CharIndexTable, c: u21, value: u16) void {
        const id = @as(u32, c) >> block_bits;
        const slot = if (id == 0)
            &table.ascii[c]
        else if (id == table.block_id)
            &table.block[c % block_size]
        else {
            if (table.get(c) == empty) {
                table.others.len += 1;
                table.others[table.others.len - 1] = .{ .c = c, .value = value };
            }
            return;
        };
        if (slot.* == empty) slot.* = value;
    }

    pub inline fn get(table: *const CharIndexTable, c: u21) u16 {
        const id = @as(u32, c) >> block_bits;
        if (id == 0) return table.ascii[c];
        if (id == table.block_id) return table.block[c % block_size];
        return table.getOther(c);
    }

    fn getOther(table: *const CharIndexTable, c: u21) u16 {
        for (table.others) |other| if (other.c == c) return other.value;
        return empty;
    }
};
