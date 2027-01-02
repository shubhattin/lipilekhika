//! The action table of the usual characters of a script, for the loop of `engine.zig`.
//!
//! Most of a text is characters which are read on their own and written as one krama. Whether that
//! is so for a character depends on its combined lookup, the entry of the map it starts and the
//! character after it. Here all of it is one `Item` per character, so the loop needs one load and
//! one (well predicted) branch. A character the table can not describe is `slow`: the loop then
//! leaves it to the general step, which is always right (the table only makes the usual case fast).

const std = @import("std");
const char_table = @import("char_table.zig");
const data = @import("data.zig");
const ListKind = data.ListKind;
const ScriptData = data.ScriptData;

/// The index of a character without one in `UsualChars.items`
pub const no_index = 256;

/// What to do with a character or a text of several ones, in one number:
///
///   bits  0..16 : the classes of the characters that continue it to a longer text
///   bits 16..18 : `slow`, `ascii_digit`
///   bits 20..28 : the krama to write
///   bit  28     : `vyanjana`
///   bits 32..48 : the class of the character itself
///
/// A script has at most some 10 characters that continue a text (but ITRANS has 21), each has a
/// class: a bit. So the class of the next character `&` the ones that an item takes tells that it
/// does not continue it, in the same `test` as `slow`. Else `UsualChars.follow` looks at the map.
pub const Item = u64;

const class_count = 15;
/// The class of the characters without an index, eg. a diacritic or one outside the script's block
const no_index_class: Item = 1 << class_count;
/// From the class of a character to the classes that an item takes
pub const class_shift = 32;
/// It is left to the general step
pub const slow: Item = 1 << 16;
/// An ASCII digit (kept as it is when the native numerals are off)
pub const ascii_digit: Item = 1 << 17;
/// The krama that is written
pub const krama_shift = 20;
/// An ASCII character that is copied as it is, is the "krama" of this index + its code
pub const first_copied = 0x80;
/// What comes next is written as after a vyanjana. In place to be added to the krama of that one:
/// `encoding.KramaTable` has all of them twice.
pub const vyanjana: Item = after_vyanjana << krama_shift;
pub const after_vyanjana = 0x100;

/// The block of a brahmic script, no character is in it if there is none (or its characters are
/// not 3 bytes long in UTF-8)
pub const Block = struct {
    /// `code point >> 7`
    id: u32,
    /// The bytes of its first character as a little-endian `u32`, but without the highest bit of
    /// the third one
    key: u32,

    /// Of the three bytes of a character `cp` of the block, the first one is the same for all of
    /// them, the second one is but for its lowest bit (bit 6 of `cp`), and of the third one only
    /// the two highest bits, which tell that it continues a character. The bytes `^ key` are `is_in`
    /// in these bits if it is one.
    ///
    /// So one comparison tells that a character is in the block **and** that it is valid UTF-8: the
    /// usual characters of a text need no validation of their own.
    pub const key_mask = 0xc0_fe_ff;
    pub const is_in = 0x80_00_00;

    const none: Block = .{ .id = std.math.maxInt(u32), .key = std.math.maxInt(u32) };

    pub fn of(id: u32) Block {
        // the scripts from U+0800 on, before the surrogates
        if (id < 0x800 >> 7 or id >= 0xd800 >> 7) return .none;
        return .{ .id = id, .key = 0xe0 | (id >> 5) | ((0x80 | ((id << 1) & 0x3e)) << 8) };
    }
};

/// The item of an entry of the map, and the first two characters that continue it: their indexes
/// (`0`: none, as NUL is always `slow`) and the entries they lead to
pub const EntryItem = struct { item: Item, next: [2]u8, longer: [2]u16 };

pub const UsualChars = struct {
    /// By index: an ASCII character is its code, one of the block of the script is `128 +` its
    /// place in it, every other one is `no_index`
    items: [no_index + 1]Item,
    /// The entry of the map that a character starts (same indexes)
    entries: [no_index + 1]u16,
    /// By entry of the map, for the texts of more than one character
    entry_items: []const EntryItem,
    block: Block,

    /// - `entry_items`: room for one per entry of the map
    pub fn init(usual: *UsualChars, script: *const ScriptData, entry_items: []EntryItem) void {
        const map = &script.map;
        const block: Block = if (script.is_brahmic) .of(map.chars.block_id) else .none;
        // the class of each character, as they come up (with more than `class_count` some share one)
        var classes: [no_index]Item = @splat(0);
        var class: u4 = 0;
        for (map.entries, entry_items, 0..) |*entry, *entry_item, i| {
            entry_item.* = itemOfEntry(script, entry, block);
            if (i != 0 and i == script.dead_consonant_sign) entry_item.item |= slow;
            for (entry_item.next) |next| if (next != 0) {
                if (classes[next] == 0) {
                    classes[next] = @as(Item, 1) << class;
                    class = (class + 1) % class_count;
                }
                entry_item.item |= classes[next];
            };
        }
        usual.* = .{
            .items = @splat(slow),
            .entries = @splat(0),
            .entry_items = entry_items,
            .block = block,
        };
        usual.items[no_index] |= no_index_class << class_shift;
        // (NUL is always the general step)
        const end: usize = if (block.id == Block.none.id) 0x80 else no_index;
        for (usual.items[1..end], usual.entries[1..end], classes[1..end], 1..) |*item, *entry, own_class, i| {
            const code = if (i < 0x80) i else (block.id << 7) | (i & 0x7f);
            const value = map.chars.get(@intCast(code));
            item.* = if (value >= char_table.skip_char_tag)
                (if (i < 0x80) first_copied + i << krama_shift else slow)
            else if (value >= char_table.direct_krama_flag)
                itemOfKrama(script, @intCast(value & ~char_table.direct_krama_flag))
            else blk: {
                entry.* = value;
                break :blk entry_items[value].item;
            };
            item.* |= own_class << class_shift;
            if (i >= '0' and i <= '9') item.* |= ascii_digit;
        }
    }
};

/// What can not be written in one step by the loop is `slow`:
/// - entries of several kramas or none (only the start of longer texts)
/// - ॐ as several characters (`AUM`, `oṃ`): after a vyanjana or inside a word it is not read as ॐ
/// - entries with another kind than the one of their krama
/// - entries that more than two characters continue
fn itemOfEntry(script: *const ScriptData, entry: *const data.Entry, block: Block) EntryItem {
    var result: EntryItem = .{ .item = slow, .next = @splat(0), .longer = @splat(0) };
    if (entry.krama.len == 1) {
        const krama = entry.krama[0];
        if ((krama > 0 or (krama == 0 and entry.is_char)) and entry.kind == ListKind.ofKrama(krama)) {
            result.item = itemOfKrama(script, krama);
        }
    }
    var used: usize = 0;
    for (entry.longer) |longer| {
        const c: u32 = longer.c;
        const index = if (c < 0x80) c else if (c >> 7 == block.id) 0x80 | (c & 0x7f) else {
            result.item |= no_index_class;
            continue;
        };
        if (used == result.longer.len) {
            result.item |= slow;
            break;
        }
        result.longer[used] = longer.entry;
        result.next[used] = @intCast(index);
        used += 1;
    }
    return result;
}

fn itemOfKrama(script: *const ScriptData, krama: i16) Item {
    const text = script.kramaText(krama);
    const is_slow = if (script.is_brahmic)
        // (the halant is the krama of its own, see `encoding.KramaTable`)
        std.mem.eql(u8, text, script.nuqta) or (krama != data.krama_halant and std.mem.eql(u8, text, script.halant))
    else
        krama == data.krama_halant or ListKind.ofKrama(krama) == .matra;
    return (@as(Item, @intCast(krama)) << krama_shift) |
        (if (is_slow) slow else 0) |
        (if (ListKind.ofKrama(krama) == .vyanjana) vyanjana else 0);
}

test "the characters that continue a text have few classes" {
    const decode = @import("decode.zig");
    for (0..@import("../scripts.zig").count) |i| {
        const script = decode.getScriptData(@fromBackingInt(@intCast(i)));
        var classes: u64 = 0;
        for (script.usual_chars.items) |item| classes += @popCount(item >> class_shift);
        // (also the one without an index)
        if (script.script != .itrans) try std.testing.expect(classes <= class_count + 1);
    }
}
