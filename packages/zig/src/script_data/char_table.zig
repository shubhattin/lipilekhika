//! Dense `codepoint -> index` lookup.
//!
//! Each script's single-character keys live in ASCII plus a handful of 128-codepoint Unicode
//! blocks (its own block, shared Devanagari punctuation, Vedic marks, ...), so a direct-indexed
//! table per block replaces hashing with one or two array loads. Blocks are ordered by
//! population so the script's primary block is probed first.

const std = @import("std");
const Allocator = std.mem.Allocator;

const block_bits = 7;
const block_size = 1 << block_bits;
const block_mask = block_size - 1;
const empty: u16 = std.math.maxInt(u16);

pub const Block = struct {
    id: u32,
    table: [block_size]u16,
};

pub const CharIndexTable = struct {
    /// codepoints 0..127
    ascii: [block_size]u16 = @splat(empty),
    blocks: []const Block = &.{},

    pub const Entry = struct { ch: u21, index: usize };

    /// Builds the table keeping the first index seen for each codepoint. The blocks are
    /// allocated with `gpa` (free them with `deinit`).
    pub fn init(gpa: Allocator, entries: []const Entry) Allocator.Error!CharIndexTable {
        var ascii: [block_size]u16 = @splat(empty);
        const Building = struct { block: Block, population: usize };
        var blocks: std.ArrayList(Building) = .empty;
        defer blocks.deinit(gpa);

        for (entries) |e| {
            const idx: u16 = @intCast(e.index);
            std.debug.assert(idx != empty);
            const c: u32 = e.ch;
            const slot = if (c < block_size) &ascii[c] else blk: {
                const block_id = c >> block_bits;
                const pos = for (blocks.items, 0..) |b, i| {
                    if (b.block.id == block_id) break i;
                } else pos: {
                    try blocks.append(gpa, .{ .block = .{ .id = block_id, .table = @splat(empty) }, .population = 0 });
                    break :pos blocks.items.len - 1;
                };
                const b = &blocks.items[pos];
                b.population += 1;
                break :blk &b.block.table[c & block_mask];
            };
            if (slot.* == empty) slot.* = idx;
        }

        // stable, so equal populations keep their order of first appearance (like the Rust crate)
        std.sort.insertion(Building, blocks.items, {}, struct {
            fn lessThan(_: void, a: Building, b: Building) bool {
                return a.population > b.population;
            }
        }.lessThan);

        const out = try gpa.alloc(Block, blocks.items.len);
        for (blocks.items, out) |b, *o| o.* = b.block;
        return .{ .ascii = ascii, .blocks = out };
    }

    pub fn deinit(table: *CharIndexTable, gpa: Allocator) void {
        gpa.free(table.blocks);
        table.* = undefined;
    }

    pub inline fn get(table: *const CharIndexTable, ch: u21) ?usize {
        const c: u32 = ch;
        const v = if (c < block_size) table.ascii[c] else blk: {
            const block_id = c >> block_bits;
            for (table.blocks) |*b| {
                if (b.id == block_id) break :blk b.table[c & block_mask];
            }
            break :blk empty;
        };
        return if (v == empty) null else v;
    }
};

test "keeps the first index and rejects missing chars" {
    const gpa = std.testing.allocator;
    var table: CharIndexTable = try .init(gpa, &.{
        .{ .ch = 'a', .index = 0 },
        .{ .ch = 'क', .index = 1 },
        .{ .ch = 'a', .index = 2 },
        .{ .ch = '𑀓', .index = 3 },
        .{ .ch = '।', .index = 4 },
        .{ .ch = 'क', .index = 5 },
    });
    defer table.deinit(gpa);
    const expectEqual = std.testing.expectEqual;
    try expectEqual(0, table.get('a'));
    try expectEqual(1, table.get('क'));
    try expectEqual(3, table.get('𑀓'));
    try expectEqual(4, table.get('।'));
    try expectEqual(null, table.get('b'));
    try expectEqual(null, table.get('ख'));
    try expectEqual(null, table.get('অ'));
    try expectEqual(null, (CharIndexTable{}).get('a'));
}

test "init frees everything when an allocation fails" {
    try std.testing.checkAllAllocationFailures(std.testing.allocator, struct {
        fn run(gpa: Allocator) !void {
            var table: CharIndexTable = try .init(gpa, &.{
                .{ .ch = 'क', .index = 0 },
                .{ .ch = '𑀓', .index = 1 },
                .{ .ch = '।', .index = 2 },
            });
            table.deinit(gpa);
        }
    }.run, .{});
}
