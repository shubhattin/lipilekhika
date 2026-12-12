//! Runtime views of `lipi_data.bin` (written by `lipi_script_data/src/lipi_data_bin.ts`).
//!
//! Every hot-path record (`KramaMeta`, `ListMeta`, `CompactMapEntry`, ...) is an `extern struct`
//! matching the binary file byte-for-byte, cast in place after one-time validation (`loader.zig`).
//! No heap allocations are used for script data or lookup tables.

const std = @import("std");
const char_table = @import("char_table.zig");
pub const CharIndexTable = char_table.CharIndexTable;
pub const BlockRec = char_table.BlockRec;
pub const block_size = char_table.block_size;
pub const empty_u16 = char_table.empty;
pub const skip_char_tag = char_table.skip_char_tag;
pub const direct_krama_flag = char_table.direct_krama_flag;
pub const no_block_id = char_table.no_block_id;

const scripts = @import("../scripts.zig");
const Script = scripts.Script;
const CustomOptions = @import("../custom_options.zig").CustomOptions;

pub const krama_flag_halant: u16 = 1 << 0;
pub const krama_flag_nuqta: u16 = 1 << 1;

pub const overflow_table_flag: u32 = 1 << 31;
pub const none_ref_len: u32 = 0xff;
pub const none_i16: i16 = std.math.minInt(i16);
pub const map_krama_none: u16 = std.math.maxInt(u16);
pub const map_krama_ref: u16 = 1 << 15;

/// A text or list reference in `lipi_data.bin`: `(offset << 8) | length` (`length == 0xff`: none).
pub const Ref = extern struct {
    raw: u32,

    pub const Range = struct { off: usize, len: usize };

    pub inline fn get(r: Ref) ?Range {
        const len = r.raw & 0xff;
        if (len == none_ref_len) return null;
        return .{ .off = r.raw >> 8, .len = len };
    }
};

/// `offset, count` of a script's slice in a section (or of a hash table in `u16s`).
pub const Table = extern struct {
    off: u32,
    len: u32,
};

/// Variant tag of a `list` item in `lipi_data.bin` (`0` = none, `1..=4` = kinds).
pub const ListKindTag = enum(u8) {
    none = 0,
    anya = 1,
    vyanjana = 2,
    matra = 3,
    svara = 4,

    pub inline fn isSome(k: ListKindTag) bool {
        return k != .none;
    }
    pub inline fn isAnya(k: ListKindTag) bool {
        return k == .anya;
    }
    pub inline fn isVyanjana(k: ListKindTag) bool {
        return k == .vyanjana;
    }
    pub inline fn isMatra(k: ListKindTag) bool {
        return k == .matra;
    }
    pub inline fn isSvara(k: ListKindTag) bool {
        return k == .svara;
    }
};

/// Public list type enum (for `getScriptKramaData` / `getScriptTypingDataMap`).
pub const ListKind = enum(u8) {
    anya,
    vyanjana,
    matra,
    svara,

    pub inline fn fromTag(tag: ListKindTag) ListKind {
        return switch (tag) {
            .none, .anya => .anya,
            .vyanjana => .vyanjana,
            .matra => .matra,
            .svara => .svara,
        };
    }
};

/// Compact per-`list` metadata (4 bytes), read in place from `lipi_data.bin`.
pub const ListMeta = extern struct {
    kind: ListKindTag,
    _pad: u8 = 0,
    /// For a svara, the first entry of its `mAtrA_krama_ref`, else `-1`.
    matra_krama_idx: i16,

    pub const empty: ListMeta = .{ .kind = .none, .matra_krama_idx = -1 };
    pub const anya: ListMeta = .{ .kind = .anya, .matra_krama_idx = -1 };
};

/// Compact per-krama metadata + slice coordinates into `krama_text_blob` (8 bytes).
pub const KramaMeta = extern struct {
    text_offset: u16,
    text_len: u8,
    kind: ListKindTag,
    /// For a svara, the first entry of its `mAtrA_krama_ref`, else `-1`.
    matra_krama_idx: i16,
    /// Bitflags (`krama_flag_halant`, `krama_flag_nuqta`).
    flags: u16,

    pub const empty: KramaMeta = .{
        .text_offset = 0,
        .text_len = 0,
        .kind = .none,
        .matra_krama_idx = -1,
        .flags = 0,
    };

    pub inline fn listMeta(m: KramaMeta) ListMeta {
        return .{ .kind = m.kind, .matra_krama_idx = m.matra_krama_idx };
    }
};

/// Precomputed classification of the `krama` of a map entry.
pub const KramaKind = enum(u8) {
    none = 0,
    /// Contains at least one non-negative krama index.
    has_output = 1,
    /// Contains only `-1` entries (prefix-only key like `c` of `ch`).
    prefix_only = 2,
};

/// Compact 24-byte entry of `text_to_krama_map` / `typing_text_to_krama_map` for
/// L1-cache-resident trie walks and single-krama emission.
pub const CompactMapEntry = extern struct {
    t0_char: u32,
    t1_char: u32,
    t0_target: u16,
    t1_target: u16,
    overflow_idx: u16,
    single_krama: i16,
    fallback_list_ref: i16,
    fallback_krama_idx: i16,
    custom_back_ref: i16,
    krama_kind: KramaKind,
    /// Bit 0 = `has_next`, bit 1 = `has_trans`, bits 2..7 = `char_len`.
    flags: u8,

    pub const no_char: u32 = std.math.maxInt(u32);
    pub const flag_has_next: u8 = 1 << 0;
    pub const flag_has_trans: u8 = 1 << 1;

    pub inline fn hasNext(e: CompactMapEntry) bool {
        return (e.flags & flag_has_next) != 0;
    }

    pub inline fn hasTransitions(e: CompactMapEntry) bool {
        return (e.flags & flag_has_trans) != 0;
    }

    pub inline fn charLen(e: CompactMapEntry) u8 {
        return e.flags >> 2;
    }

    pub inline fn nextTarget(e: CompactMapEntry, ch: u21, overflow: Overflow) ?usize {
        const c: u32 = ch;
        if (e.t0_char == c) return e.t0_target;
        if (e.t1_char == c) return e.t1_target;
        if (e.overflow_idx != empty_u16) return overflow.get(e.overflow_idx, ch);
        return null;
    }
};

pub const CustomRec = extern struct {
    text: Ref,
    list_ref: i16,
    back_ref: i16,
};

pub const CharTableRec = extern struct {
    ascii: u32,
    primary_block_id: u32,
    primary_block: u32,
    extra_blocks: Ref,
};

pub const OverflowRec = extern struct {
    a: u32,
    b: u32,
    c: u32,
    d: u32,

    pub inline fn charTableRec(r: OverflowRec) CharTableRec {
        return .{
            .ascii = r.a,
            .primary_block_id = r.b,
            .primary_block = r.c,
            .extra_blocks = .{ .raw = r.d & ~overflow_table_flag },
        };
    }
};

pub const ScriptRec = extern struct {
    name: Ref,
    id: u32,
    kind: u32,
    schwa_property: u32,
    halant: Ref,
    nuqta: Ref,
    schwa_character: Ref,
    dead_consonant_sign: i32,
    kramas: Table,
    maps: Table,
    typing_maps: Table,
    ov_recs: Table,
    customs: Table,
    lists: Table,
    krama_hash: Table,
    map_hash: Table,
    typing_hash: Table,
    custom_hash: Table,
    krama_chars: CharTableRec,
    map_chars: CharTableRec,
    typing_chars: CharTableRec,
    combined_chars: CharTableRec,
    typing_combined_chars: CharTableRec,
};

pub const OptionRec = extern struct {
    key: Ref,
    from_script_name: Ref,
    from_script_type: u32,
    to_script_name: Ref,
    to_script_type: u32,
    check_in: u32,
    rules: Ref,
};

pub const RuleRec = extern struct {
    kind: u32,
    use_replace: u32,
    check_in: u32,
    prev: Ref,
    following: Ref,
    replace_with: Ref,
    to_replace: Ref,
    replace_text: Ref,
};

// Pin every struct size and field offset against `lipi_script_data/src/lipi_data_bin.ts`.
comptime {
    std.debug.assert(@sizeOf(Ref) == 4);
    std.debug.assert(@sizeOf(Table) == 8 and @offsetOf(Table, "len") == 4);
    std.debug.assert(@sizeOf(ListMeta) == 4);
    std.debug.assert(@offsetOf(ListMeta, "kind") == 0);
    std.debug.assert(@offsetOf(ListMeta, "matra_krama_idx") == 2);
    std.debug.assert(@sizeOf(KramaMeta) == 8);
    std.debug.assert(@offsetOf(KramaMeta, "text_offset") == 0);
    std.debug.assert(@offsetOf(KramaMeta, "text_len") == 2);
    std.debug.assert(@offsetOf(KramaMeta, "kind") == 3);
    std.debug.assert(@offsetOf(KramaMeta, "matra_krama_idx") == 4);
    std.debug.assert(@offsetOf(KramaMeta, "flags") == 6);
    std.debug.assert(@sizeOf(CompactMapEntry) == 24);
    std.debug.assert(@offsetOf(CompactMapEntry, "t0_char") == 0);
    std.debug.assert(@offsetOf(CompactMapEntry, "t1_char") == 4);
    std.debug.assert(@offsetOf(CompactMapEntry, "t0_target") == 8);
    std.debug.assert(@offsetOf(CompactMapEntry, "t1_target") == 10);
    std.debug.assert(@offsetOf(CompactMapEntry, "overflow_idx") == 12);
    std.debug.assert(@offsetOf(CompactMapEntry, "single_krama") == 14);
    std.debug.assert(@offsetOf(CompactMapEntry, "fallback_list_ref") == 16);
    std.debug.assert(@offsetOf(CompactMapEntry, "fallback_krama_idx") == 18);
    std.debug.assert(@offsetOf(CompactMapEntry, "custom_back_ref") == 20);
    std.debug.assert(@offsetOf(CompactMapEntry, "krama_kind") == 22);
    std.debug.assert(@offsetOf(CompactMapEntry, "flags") == 23);
    std.debug.assert(@sizeOf(CustomRec) == 8);
    std.debug.assert(@offsetOf(CustomRec, "list_ref") == 4 and @offsetOf(CustomRec, "back_ref") == 6);
    std.debug.assert(@sizeOf(CharTableRec) == 16);
    std.debug.assert(@offsetOf(CharTableRec, "primary_block_id") == 4);
    std.debug.assert(@offsetOf(CharTableRec, "primary_block") == 8);
    std.debug.assert(@offsetOf(CharTableRec, "extra_blocks") == 12);
    std.debug.assert(@sizeOf(OverflowRec) == 16);
    std.debug.assert(@offsetOf(OverflowRec, "b") == 4);
    std.debug.assert(@offsetOf(OverflowRec, "c") == 8);
    std.debug.assert(@offsetOf(OverflowRec, "d") == 12);
    std.debug.assert(@sizeOf(ScriptRec) == 192);
    std.debug.assert(@offsetOf(ScriptRec, "name") == 0);
    std.debug.assert(@offsetOf(ScriptRec, "id") == 4);
    std.debug.assert(@offsetOf(ScriptRec, "kind") == 8);
    std.debug.assert(@offsetOf(ScriptRec, "schwa_property") == 12);
    std.debug.assert(@offsetOf(ScriptRec, "halant") == 16);
    std.debug.assert(@offsetOf(ScriptRec, "nuqta") == 20);
    std.debug.assert(@offsetOf(ScriptRec, "schwa_character") == 24);
    std.debug.assert(@offsetOf(ScriptRec, "dead_consonant_sign") == 28);
    std.debug.assert(@offsetOf(ScriptRec, "kramas") == 32);
    std.debug.assert(@offsetOf(ScriptRec, "maps") == 40);
    std.debug.assert(@offsetOf(ScriptRec, "typing_maps") == 48);
    std.debug.assert(@offsetOf(ScriptRec, "ov_recs") == 56);
    std.debug.assert(@offsetOf(ScriptRec, "customs") == 64);
    std.debug.assert(@offsetOf(ScriptRec, "lists") == 72);
    std.debug.assert(@offsetOf(ScriptRec, "krama_hash") == 80);
    std.debug.assert(@offsetOf(ScriptRec, "map_hash") == 88);
    std.debug.assert(@offsetOf(ScriptRec, "typing_hash") == 96);
    std.debug.assert(@offsetOf(ScriptRec, "custom_hash") == 104);
    std.debug.assert(@offsetOf(ScriptRec, "krama_chars") == 112);
    std.debug.assert(@offsetOf(ScriptRec, "map_chars") == 128);
    std.debug.assert(@offsetOf(ScriptRec, "typing_chars") == 144);
    std.debug.assert(@offsetOf(ScriptRec, "combined_chars") == 160);
    std.debug.assert(@offsetOf(ScriptRec, "typing_combined_chars") == 176);
    std.debug.assert(@sizeOf(OptionRec) == 28);
    std.debug.assert(@offsetOf(OptionRec, "from_script_name") == 4);
    std.debug.assert(@offsetOf(OptionRec, "from_script_type") == 8);
    std.debug.assert(@offsetOf(OptionRec, "to_script_name") == 12);
    std.debug.assert(@offsetOf(OptionRec, "to_script_type") == 16);
    std.debug.assert(@offsetOf(OptionRec, "check_in") == 20);
    std.debug.assert(@offsetOf(OptionRec, "rules") == 24);
    std.debug.assert(@sizeOf(RuleRec) == 32);
    std.debug.assert(@offsetOf(RuleRec, "use_replace") == 4);
    std.debug.assert(@offsetOf(RuleRec, "check_in") == 8);
    std.debug.assert(@offsetOf(RuleRec, "prev") == 12);
    std.debug.assert(@offsetOf(RuleRec, "following") == 16);
    std.debug.assert(@offsetOf(RuleRec, "replace_with") == 20);
    std.debug.assert(@offsetOf(RuleRec, "to_replace") == 24);
    std.debug.assert(@offsetOf(RuleRec, "replace_text") == 28);
}

/// Static lookup for single-krama map entries (stored inline in `map_krama` as `k + 1`).
pub const single_krama_table: [256]i16 = blk: {
    var t: [256]i16 = undefined;
    for (&t, 0..) |*slot, i| slot.* = @as(i16, @intCast(i)) - 1;
    break :blk t;
};

/// Shared pools of `lipi_data.bin`.
pub const Pools = struct {
    strs: []const u8,
    i16s: []const i16,
    u16s: []const u16,
    refs: []const Ref,
    blocks: []const BlockRec,
    ov_chars: []const u32,
    ov_targets: []const u16,
    rules: []const RuleRec,

    pub inline fn optStr(p: *const Pools, r: Ref) ?[]const u8 {
        const range = r.get() orelse return null;
        return p.strs[range.off..][0..range.len];
    }

    pub inline fn str(p: *const Pools, r: Ref) []const u8 {
        return p.optStr(r) orelse "";
    }

    pub inline fn i16Slice(p: *const Pools, r: Ref) []const i16 {
        const range = r.get() orelse return &.{};
        return p.i16s[range.off..][0..range.len];
    }

    pub inline fn refSlice(p: *const Pools, r: Ref) ?[]const Ref {
        const range = r.get() orelse return null;
        return p.refs[range.off..][0..range.len];
    }

    pub inline fn blockSlice(p: *const Pools, r: Ref) []const BlockRec {
        const range = r.get() orelse return &.{};
        return p.blocks[range.off..][0..range.len];
    }

    pub inline fn slots128(p: *const Pools, off: u32) *const [block_size]u16 {
        return p.u16s[off..][0..block_size];
    }

    pub inline fn charTable(p: *const Pools, t: CharTableRec) CharIndexTable {
        return .{
            .ascii = p.slots128(t.ascii),
            .primary_block = p.slots128(t.primary_block),
            .primary_block_id = t.primary_block_id,
            .extra_blocks = p.blockSlice(t.extra_blocks),
            .u16s = p.u16s.ptr,
        };
    }

    pub inline fn mapKrama(p: *const Pools, v: u16) ?[]const i16 {
        if (v == map_krama_none) return null;
        if ((v & map_krama_ref) == 0) {
            return single_krama_table[v..][0..1];
        }
        const r = p.refs[v & ~map_krama_ref];
        return p.i16Slice(r);
    }

    pub fn ruleAt(p: *const Pools, r: *const RuleRec) Rule {
        const use_replace: ?bool = switch (r.use_replace) {
            1 => false,
            2 => true,
            else => null,
        };
        const check_in: ?CheckIn = switch (r.check_in) {
            1 => .input,
            2 => .output,
            else => null,
        };
        if (r.kind == 0) {
            return .{ .replace_prev_krama_keys = .{
                .use_replace = use_replace,
                .prev = p.i16Slice(r.prev),
                .following = p.i16Slice(r.following),
                .replace_with = p.i16Slice(r.replace_with),
                .check_in = check_in,
            } };
        }
        return .{ .direct_replace = .{
            .use_replace = use_replace,
            .to_replace = .{ .refs = p.refSlice(r.to_replace) orelse &.{}, .pools = p },
            .replace_with = p.i16Slice(r.replace_with),
            .replace_text = p.optStr(r.replace_text),
            .check_in = check_in,
        } };
    }
};

/// Overflow trie transitions of a script.
pub const Overflow = struct {
    recs: []const OverflowRec,
    pools: *const Pools,

    pub inline fn get(o: Overflow, idx: usize, ch: u21) ?usize {
        const r = o.recs[idx];
        if ((r.d & overflow_table_flag) == 0) {
            const off: usize = r.a;
            const len: usize = r.b;
            const chars = o.pools.ov_chars[off..][0..len];
            const c: u32 = ch;
            for (chars, 0..) |x, i| {
                if (x == c) return o.pools.ov_targets[off + i];
            }
            return null;
        }
        return o.getFromTable(r, ch);
    }

    noinline fn getFromTable(o: Overflow, r: OverflowRec, ch: u21) ?usize {
        @branchHint(.cold);
        return o.pools.charTable(r.charTableRec()).get(ch);
    }
};

/// `text_to_krama_map` / `typing_text_to_krama_map` view, read in place.
pub const MapTable = struct {
    compact: []const CompactMapEntry,
    text_off: []const u16,
    text_len: []const u8,
    krama_col: []const u16,
    overflow: Overflow,
    pools: *const Pools,

    pub inline fn len(m: MapTable) usize {
        return m.compact.len;
    }

    pub inline fn text(m: MapTable, i: usize) []const u8 {
        return m.pools.strs[m.text_off[i]..][0..m.text_len[i]];
    }

    pub inline fn krama(m: MapTable, i: usize) ?[]const i16 {
        return m.pools.mapKrama(m.krama_col[i]);
    }

    pub inline fn entry(m: MapTable, i: usize) CompactMapEntry {
        return m.compact[i];
    }

    pub inline fn nextTarget(m: MapTable, i: usize, ch: u21) ?usize {
        return m.compact[i].nextTarget(ch, m.overflow);
    }

    pub inline fn nextContains(m: MapTable, i: usize, ch: u21) bool {
        return m.nextTarget(i, ch) != null;
    }
};

pub const CustomScriptChar = struct {
    text: []const u8,
    list_ref: ?i16,
    back_ref: ?i16,
};

pub const CustomChars = struct {
    recs: []const CustomRec,
    pools: *const Pools,

    pub inline fn len(c: CustomChars) usize {
        return c.recs.len;
    }

    pub inline fn text(c: CustomChars, i: usize) []const u8 {
        return c.pools.str(c.recs[i].text);
    }

    pub inline fn at(c: CustomChars, i: usize) CustomScriptChar {
        const r = c.recs[i];
        return .{
            .text = c.pools.str(r.text),
            .list_ref = if (r.list_ref == none_i16) null else r.list_ref,
            .back_ref = if (r.back_ref == none_i16) null else r.back_ref,
        };
    }
};

/// `std.mem.eql(u8, a, b)`, inlined, for the short texts of the script data: the same slice is
/// equal at once, up to 16 bytes are compared with two overlapping loads.
pub inline fn eqlStr(a: []const u8, b: []const u8) bool {
    if (a.len != b.len) return false;
    const n = a.len;
    if (a.ptr == b.ptr or n == 0) return true;
    if (n >= 8 and n <= 16) {
        const x = std.mem.readInt(u64, a.ptr[0..8], .little) ^ std.mem.readInt(u64, b.ptr[0..8], .little);
        const y = std.mem.readInt(u64, (a.ptr + n - 8)[0..8], .little) ^ std.mem.readInt(u64, (b.ptr + n - 8)[0..8], .little);
        return x | y == 0;
    }
    if (n >= 4 and n < 8) {
        const x = std.mem.readInt(u32, a.ptr[0..4], .little) ^ std.mem.readInt(u32, b.ptr[0..4], .little);
        const y = std.mem.readInt(u32, (a.ptr + n - 4)[0..4], .little) ^ std.mem.readInt(u32, (b.ptr + n - 4)[0..4], .little);
        return x | y == 0;
    }
    if (n < 4) return (a.ptr[0] ^ b.ptr[0]) | (a.ptr[n / 2] ^ b.ptr[n / 2]) | (a.ptr[n - 1] ^ b.ptr[n - 1]) == 0;
    return std.mem.eql(u8, a, b);
}

/// The hash of the prebuilt lookup tables in `lipi_data.bin` (identical to `hashText` of
/// `lipi_data_bin.ts` and `hash_text` of Rust `blob.rs`).
pub inline fn hashText(bytes: []const u8) u32 {
    var h: u32 = 0x811c_9dc5 ^ @as(u32, @truncate(bytes.len));
    var i: usize = 0;
    while (i + 4 <= bytes.len) : (i += 4) {
        const chunk = std.mem.readInt(u32, bytes[i..][0..4], .little);
        h = std.math.rotl(u32, h ^ chunk, 13) *% 0x9e37_79b1;
    }
    const rem = bytes.len - i;
    if (rem != 0) {
        const last: u32 = switch (rem) {
            1 => bytes[i],
            2 => @as(u32, bytes[i]) | (@as(u32, bytes[i + 1]) << 8),
            else => @as(u32, bytes[i]) | (@as(u32, bytes[i + 1]) << 8) | (@as(u32, bytes[i + 2]) << 16),
        };
        h = std.math.rotl(u32, h ^ last, 13) *% 0x9e37_79b1;
    }
    h ^= h >> 16;
    h *%= 0x85eb_ca6b;
    return h ^ (h >> 13);
}

/// The codepoint of a text of exactly one codepoint, or `null`.
pub inline fn singleChar(text: []const u8) ?u21 {
    if (text.len == 0) return null;
    const b0 = text[0];
    if (b0 < 0x80) return if (text.len == 1) b0 else null;
    const seq_len = std.unicode.utf8ByteSequenceLength(b0) catch return null;
    if (seq_len != text.len) return null;
    return std.unicode.utf8Decode(text) catch null;
}

/// Open-addressed hash table lookup in a prebuilt `u16` table from `lipi_data.bin`.
pub inline fn hashLookup(slots: []const u16, text: []const u8, ctx: anytype, comptime keyFn: fn (@TypeOf(ctx), usize) []const u8) ?usize {
    if (slots.len == 0) return null;
    const mask = slots.len - 1;
    var i: usize = @as(usize, hashText(text)) & mask;
    while (true) {
        const v = slots[i];
        if (v == 0) return null;
        const idx: usize = v - 1;
        if (eqlStr(keyFn(ctx, idx), text)) return idx;
        i = (i + 1) & mask;
    }
}

pub const ScriptData = struct {
    script_name: []const u8,
    script_id: u8,
    kind: Kind,

    text_to_krama_map: MapTable,
    typing_text_to_krama_map: MapTable,
    custom_script_chars_arr: CustomChars,

    krama_text_char_lookup: CharIndexTable,
    text_to_krama_char_lookup: CharIndexTable,
    typing_text_to_krama_char_lookup: CharIndexTable,
    combined_char_lookup: CharIndexTable,
    typing_combined_char_lookup: CharIndexTable,

    krama_hash: []const u16,
    map_hash: []const u16,
    typing_hash: []const u16,
    custom_hash: []const u16,

    compact_map: []const CompactMapEntry,
    compact_typing_map: []const CompactMapEntry,
    overflow_transitions: Overflow,
    dead_consonant_sign_index: ?usize,
    krama_text_blob: []const u8,
    krama_meta: []const KramaMeta,
    list_meta: []const ListMeta,

    pub const Kind = union(enum) {
        brahmic: struct {
            schwa_property: bool,
            halant: []const u8,
            nuqta: ?[]const u8,
        },
        other: struct {
            schwa_character: []const u8,
        },
    };

    pub inline fn isBrahmic(data: *const ScriptData) bool {
        return data.kind == .brahmic;
    }

    pub inline fn isOther(data: *const ScriptData) bool {
        return data.kind == .other;
    }

    pub inline fn halant(data: *const ScriptData) ?[]const u8 {
        return switch (data.kind) {
            .brahmic => |b| b.halant,
            .other => null,
        };
    }

    pub inline fn kramaTextOfIndex(data: *const ScriptData, idx: usize) []const u8 {
        if (idx >= data.krama_meta.len) return "";
        const m = data.krama_meta[idx];
        return data.krama_text_blob[m.text_offset..][0..m.text_len];
    }

    pub inline fn kramaTextOrNull(data: *const ScriptData, idx: i16) ?[]const u8 {
        if (idx < 0) return null;
        const i: usize = @intCast(idx);
        if (i >= data.krama_meta.len) return null;
        const m = data.krama_meta[i];
        return data.krama_text_blob[m.text_offset..][0..m.text_len];
    }

    pub inline fn kramaTextOrEmpty(data: *const ScriptData, idx: i16) []const u8 {
        if (idx < 0) return "";
        return data.kramaTextOfIndex(@intCast(idx));
    }

    pub inline fn kramaMetaOf(data: *const ScriptData, idx: usize) KramaMeta {
        return if (idx < data.krama_meta.len) data.krama_meta[idx] else KramaMeta.empty;
    }

    pub inline fn kramaListMetaOfIndex(data: *const ScriptData, idx: usize) ListMeta {
        return if (idx < data.krama_meta.len) data.krama_meta[idx].listMeta() else ListMeta.empty;
    }

    pub inline fn kramaListMeta(data: *const ScriptData, idx: i16) ListMeta {
        return if (idx < 0) ListMeta.empty else data.kramaListMetaOfIndex(@intCast(idx));
    }

    pub inline fn kramaKind(data: *const ScriptData, idx: i16) ListKindTag {
        if (idx < 0) return .none;
        const i: usize = @intCast(idx);
        return if (i < data.krama_meta.len) data.krama_meta[i].kind else .none;
    }

    pub inline fn kramaIsHalant(data: *const ScriptData, idx: i16) bool {
        if (idx < 0) return false;
        const i: usize = @intCast(idx);
        return i < data.krama_meta.len and (data.krama_meta[i].flags & krama_flag_halant) != 0;
    }

    pub inline fn listMetaOf(data: *const ScriptData, list_ref: i16) ListMeta {
        if (list_ref < 0) return ListMeta.empty;
        const i: usize = @intCast(list_ref);
        return if (i < data.list_meta.len) data.list_meta[i] else ListMeta.empty;
    }

    pub inline fn kramaIndexOfChar(data: *const ScriptData, ch: u21) ?usize {
        return data.krama_text_char_lookup.get(ch);
    }

    pub inline fn kramaIndexOfText(data: *const ScriptData, text: []const u8) ?usize {
        if (singleChar(text)) |ch| return data.krama_text_char_lookup.get(ch);
        return hashLookup(data.krama_hash, text, data, struct {
            fn key(d: *const ScriptData, i: usize) []const u8 {
                return d.kramaTextOfIndex(i);
            }
        }.key);
    }

    pub inline fn textToKramaMapCharIndex(data: *const ScriptData, ch: u21, use_typing_map: bool) ?usize {
        return if (use_typing_map)
            data.typing_text_to_krama_char_lookup.get(ch)
        else
            data.text_to_krama_char_lookup.get(ch);
    }

    pub inline fn textToKramaMapIndex(data: *const ScriptData, text: []const u8, use_typing_map: bool) ?usize {
        if (singleChar(text)) |ch| return data.textToKramaMapCharIndex(ch, use_typing_map);
        const map = if (use_typing_map) data.typing_text_to_krama_map else data.text_to_krama_map;
        const hash = if (use_typing_map) data.typing_hash else data.map_hash;
        return hashLookup(hash, text, map, struct {
            fn key(m: MapTable, i: usize) []const u8 {
                return m.text(i);
            }
        }.key);
    }

    pub inline fn customScriptCharIndexOfText(data: *const ScriptData, text: []const u8) ?usize {
        return hashLookup(data.custom_hash, text, data.custom_script_chars_arr, struct {
            fn key(c: CustomChars, i: usize) []const u8 {
                return c.text(i);
            }
        }.key);
    }

    pub inline fn isMatraChar(data: *const ScriptData, c: u21) bool {
        const i = data.kramaIndexOfChar(c) orelse return false;
        return data.kramaListMetaOfIndex(i).kind == .matra;
    }
};

pub const CustomOptionScriptType = enum { brahmic, other, all };
pub const CheckIn = enum { input, output };

pub const ToReplace = struct {
    refs: []const Ref,
    pools: *const Pools,

    pub inline fn len(t: ToReplace) usize {
        return t.refs.len;
    }

    pub inline fn at(t: ToReplace, i: usize) []const i16 {
        return t.pools.i16Slice(t.refs[i]);
    }
};

pub const TextList = struct {
    refs: []const Ref,
    pools: *const Pools,

    pub inline fn contains(l: TextList, name: []const u8) bool {
        for (l.refs) |r| {
            if (eqlStr(l.pools.str(r), name)) return true;
        }
        return false;
    }
};

pub const Rule = union(enum) {
    replace_prev_krama_keys: struct {
        use_replace: ?bool,
        prev: []const i16,
        following: []const i16,
        replace_with: []const i16,
        check_in: ?CheckIn,
    },
    direct_replace: struct {
        use_replace: ?bool,
        to_replace: ToReplace,
        replace_with: []const i16,
        replace_text: ?[]const u8,
        check_in: ?CheckIn,
    },

    pub inline fn useReplace(rule: Rule) ?bool {
        return switch (rule) {
            inline else => |r| r.use_replace,
        };
    }

    pub inline fn checkIn(rule: Rule) ?CheckIn {
        return switch (rule) {
            inline else => |r| r.check_in,
        };
    }
};

pub const CustomOptionInfo = struct {
    key: []const u8,
    from_script_name: ?TextList,
    from_script_type: ?CustomOptionScriptType,
    to_script_name: ?TextList,
    to_script_type: ?CustomOptionScriptType,
    rules: []const RuleRec,
    pools: *const Pools,

    pub inline fn ruleAt(info: CustomOptionInfo, i: usize) Rule {
        return info.pools.ruleAt(&info.rules[i]);
    }
};

/// The data of all scripts and custom option rules (zero heap allocations: fixed arrays of
/// views directly into `lipi_data.bin`).
pub const LipiData = struct {
    pools: Pools,
    script_data: [scripts.count]ScriptData,
    custom_options: [CustomOptions.keys.len]CustomOptionInfo,

    pub inline fn get(data: *const LipiData, script: Script) *const ScriptData {
        return &data.script_data[@backingInt(script)];
    }
};

test "eqlStr is std.mem.eql" {
    const words = [_][]const u8{ "", "a", "b", "ab", "ba", "abc", "abd", "क", "ख", "क्ष", "क्श", "abcdefgh", "abcdefgi", "bbcdefgh", "abcdefghijklmnop", "abcdefghijklmnoq", "abcdefghijklmnopq", "abcdefghijklmnopr" };
    for (words) |x| for (words) |y| {
        try std.testing.expectEqual(std.mem.eql(u8, x, y), eqlStr(x, y));
    };
}
