//! Dense `codepoint -> index` lookup, read in place from `lipi_data.bin` (built by
//! `lipi_data_bin.ts`, first index of a char wins).
//!
//! Each script's single-character keys live in ASCII plus a handful of 128-codepoint Unicode
//! blocks (its own block, shared Devanagari punctuation, Vedic marks, ...), so a direct-indexed
//! table per block replaces hashing with one or two array loads. The most-populated non-ASCII
//! block is probed inline as `primary_block`; any remaining blocks live in `extra_blocks`.

const std = @import("std");

pub const block_bits: u5 = 7;
pub const block_size: usize = 1 << block_bits;
pub const block_mask: usize = block_size - 1;
pub const empty: u16 = std.math.maxInt(u16);
/// Tag in `combined_char_lookup` for passthrough skip characters (`' '`, `'\n'`, `,`, etc.).
pub const skip_char_tag: u16 = std.math.maxInt(u16) - 1;
/// Tag bit in `combined_char_lookup`: when set (and value < `skip_char_tag`), the low 15 bits
/// are a direct `krama_text_arr` index (meaning the char is not in `text_to_krama_map`).
pub const direct_krama_flag: u16 = 1 << 15;
/// Sentinel `primary_block_id` when a table has no non-ASCII blocks.
pub const no_block_id: u32 = std.math.maxInt(u32);

/// A 128-codepoint block record in `lipi_data.bin` (`blocks` section).
pub const BlockRec = extern struct {
    id: u32,
    /// Offset of the 128 slots in `u16s`.
    values: u32,
};

comptime {
    std.debug.assert(@sizeOf(BlockRec) == 8);
    std.debug.assert(@offsetOf(BlockRec, "id") == 0);
    std.debug.assert(@offsetOf(BlockRec, "values") == 4);
}

pub const CharIndexTable = struct {
    ascii: *const [block_size]u16,
    primary_block: *const [block_size]u16,
    /// Always `>= 1` (ASCII lives in `ascii`, or `no_block_id` if none).
    primary_block_id: u32,
    extra_blocks: []const BlockRec,
    u16s: [*]const u16,

    noinline fn getExtra(table: *const CharIndexTable, block_id: u32, slot: usize) u16 {
        @branchHint(.cold);
        for (table.extra_blocks) |b| {
            if (b.id == block_id) return table.u16s[@as(usize, b.values) + slot];
        }
        return empty;
    }

    /// Raw `u16` lookup optimized for ASCII-heavy inputs (Other -> Brahmic, typing).
    pub inline fn getRawAscii(table: *const CharIndexTable, ch: u21) u16 {
        const c: u32 = ch;
        if (c < block_size) {
            @branchHint(.likely);
            return table.ascii[c];
        }
        const block_id = c >> block_bits;
        if (block_id == table.primary_block_id) {
            return table.primary_block[c & block_mask];
        }
        if (table.extra_blocks.len == 0) return empty;
        return table.getExtra(block_id, c & block_mask);
    }

    /// Raw `u16` lookup optimized for Brahmic inputs (primary Unicode block probed first).
    /// Relies on `primary_block_id != 0` (checked at load), so ASCII (`c >> 7 == 0`) never matches
    /// `primary_block_id` and falls through to `ascii`.
    pub inline fn getRawBrahmic(table: *const CharIndexTable, ch: u21) u16 {
        const c: u32 = ch;
        const block_id = c >> block_bits;
        if (block_id == table.primary_block_id) {
            @branchHint(.likely);
            return table.primary_block[c & block_mask];
        }
        if (c < block_size) return table.ascii[c];
        if (table.extra_blocks.len == 0) return empty;
        return table.getExtra(block_id, c & block_mask);
    }

    pub inline fn getRaw(table: *const CharIndexTable, ch: u21) u16 {
        return table.getRawAscii(ch);
    }

    pub inline fn get(table: *const CharIndexTable, ch: u21) ?usize {
        const v = table.getRawAscii(ch);
        return if (v == empty) null else v;
    }
};

test "CharIndexTable ASCII, primary block, and extra blocks" {
    var u16s: [block_size * 3]u16 = @splat(empty);
    u16s['a'] = 0;
    // primary block: Devanagari (U+0900..U+097F => block_id = 0x900 >> 7 = 18)
    const dev_cp: u21 = 'क'; // U+0915
    u16s[block_size + (dev_cp & block_mask)] = 1;
    // extra block: Brahmi (U+11000..U+1107F => block_id = 0x11000 >> 7 = 544)
    const brahmi_cp: u21 = '𑀓';
    u16s[block_size * 2 + (brahmi_cp & block_mask)] = 3;

    const extras = [_]BlockRec{.{ .id = @as(u32, brahmi_cp) >> block_bits, .values = block_size * 2 }};
    const table: CharIndexTable = .{
        .ascii = u16s[0..block_size],
        .primary_block = u16s[block_size..][0..block_size],
        .primary_block_id = @as(u32, dev_cp) >> block_bits,
        .extra_blocks = &extras,
        .u16s = &u16s,
    };

    try std.testing.expectEqual(@as(?usize, 0), table.get('a'));
    try std.testing.expectEqual(@as(?usize, 1), table.get(dev_cp));
    try std.testing.expectEqual(@as(?usize, 3), table.get(brahmi_cp));
    try std.testing.expectEqual(@as(?usize, null), table.get('b'));
    try std.testing.expectEqual(@as(?usize, null), table.get('ख'));
    try std.testing.expectEqual(@as(u16, 0), table.getRawBrahmic('a'));
    try std.testing.expectEqual(@as(u16, 1), table.getRawBrahmic(dev_cp));
    try std.testing.expectEqual(@as(u16, 3), table.getRawBrahmic(brahmi_cp));
    try std.testing.expectEqual(empty, table.getRawBrahmic('ख'));
}
