//! Zero-copy loader for the embedded `src/generated/lipi_data.bin` (written by
//! `bun run make-script-data`, see `lipi_script_data/src/lipi_data_bin.ts` for the format).
//!
//! Records are cast directly from the 8-byte-aligned embedded bytes: nothing is decoded or
//! copied, and zero heap allocations are made (`LipiData` lives in static storage). On first
//! use every section, UTF-8 text, enum tag, index, char table, hash table and trie transition
//! is validated once.

const std = @import("std");
const builtin = @import("builtin");
const schema = @import("schema.zig");
const scripts = @import("../scripts.zig");
const CustomOptions = @import("../custom_options.zig").CustomOptions;

const LipiData = schema.LipiData;
const ScriptData = schema.ScriptData;
const Pools = schema.Pools;
const Ref = schema.Ref;
const Table = schema.Table;

comptime {
    if (builtin.cpu.arch.endian() != .little) {
        @compileError("lipi_data.bin is little-endian: big-endian targets are not supported");
    }
}

const raw_embed = @embedFile("../generated/lipi_data.bin");
/// The embedded binary data, 8-byte aligned in `.rodata` for direct in-place section casts.
const lipi_data_bytes: [raw_embed.len]u8 align(8) = raw_embed.*;

const magic = "LIPIDATA";
/// Must match `LIPI_DATA_VERSION` in `lipi_script_data/src/lipi_data_bin.ts`.
pub const format_version: u32 = 2;
const section_count: usize = 18;
const header_size: usize = 16 + section_count * 8;

const Sec = struct {
    const strs = 0;
    const i16s = 1;
    const u16s = 2;
    const refs = 3;
    const krama_meta = 4;
    const list_meta = 5;
    const compact_maps = 6;
    const map_text_off = 7;
    const map_text_len = 8;
    const map_krama = 9;
    const ov_recs = 10;
    const ov_chars = 11;
    const ov_targets = 12;
    const customs = 13;
    const blocks = 14;
    const scripts_sec = 15;
    const options = 16;
    const rules = 17;
};

// Catch a stale or foreign `lipi_data.bin` at compile time (full validation runs once on load).
comptime {
    std.debug.assert(lipi_data_bytes.len >= header_size);
    for (magic, 0..) |m, i| std.debug.assert(lipi_data_bytes[i] == m);
    const ver = std.mem.readInt(u32, lipi_data_bytes[8..12], .little);
    if (ver != format_version) {
        @compileError("lipi_data.bin has an incompatible format version: run `bun run make-script-data`");
    }
    const total = std.mem.readInt(u32, lipi_data_bytes[12..16], .little);
    if (total != lipi_data_bytes.len) {
        @compileError("lipi_data.bin has the wrong length: run `bun run make-script-data`");
    }
}

const State = enum(u8) { uninit, initializing, done };
var state: std.atomic.Value(State) = .init(.uninit);
var lipi_data: LipiData = undefined;

/// The data of all scripts, validated once on the first call (thread safe, zero heap allocations).
pub inline fn get() *const LipiData {
    if (state.load(.acquire) == .done) return &lipi_data;
    return initSlow();
}

noinline fn initSlow() *const LipiData {
    @branchHint(.cold);
    if (state.cmpxchgStrong(.uninit, .initializing, .acquire, .acquire)) |current| {
        if (current == .initializing) {
            while (state.load(.acquire) != .done) std.atomic.spinLoopHint();
        }
        return &lipi_data;
    }
    loadFromBytes(&lipi_data_bytes, &lipi_data) catch |err| {
        std.debug.panic("loading embedded lipi_data.bin failed: {t}", .{err});
    };
    state.store(.done, .release);
    return &lipi_data;
}

pub const LoadError = error{
    InvalidMagic,
    UnsupportedVersion,
    WrongLength,
    SectionOutOfBounds,
    SectionUnaligned,
    InvalidUtf8,
    InvalidRecord,
    OutOfSync,
    MalformedData,
};

fn readU32(b: []const u8, at: usize) u32 {
    return std.mem.readInt(u32, b[at..][0..4], .little);
}

fn sectionBytes(b: []const u8, index: usize, elem_size: usize) LoadError![]const u8 {
    const off: usize = readU32(b, 16 + index * 8);
    const count: usize = readU32(b, 20 + index * 8);
    const byte_len = std.math.mul(usize, count, elem_size) catch return error.SectionOutOfBounds;
    const end = std.math.add(usize, off, byte_len) catch return error.SectionOutOfBounds;
    if (end > b.len) return error.SectionOutOfBounds;
    return b[off..end];
}

fn castSection(comptime T: type, b: []const u8, index: usize) LoadError![]const T {
    const bytes = try sectionBytes(b, index, @sizeOf(T));
    const addr = @intFromPtr(bytes.ptr);
    if (addr % @alignOf(T) != 0) return error.SectionUnaligned;
    const ptr: [*]const T = @ptrCast(@alignCast(bytes.ptr));
    return ptr[0 .. bytes.len / @sizeOf(T)];
}

fn tableRange(t: Table, max_len: usize) LoadError!struct { off: usize, end: usize } {
    const off: usize = t.off;
    const end = std.math.add(usize, off, t.len) catch return error.SectionOutOfBounds;
    if (end > max_len) return error.SectionOutOfBounds;
    return .{ .off = off, .end = end };
}

fn checkRefRange(r: Ref, max_len: usize) LoadError!void {
    const range = r.get() orelse return;
    const end = std.math.add(usize, range.off, range.len) catch return error.MalformedData;
    if (end > max_len) return error.MalformedData;
}

fn isUtf8Boundary(s: []const u8, i: usize) bool {
    return i == s.len or (i < s.len and (s[i] & 0xC0) != 0x80);
}

fn checkStrRange(strs: []const u8, off: usize, len: usize) LoadError!void {
    const end = std.math.add(usize, off, len) catch return error.MalformedData;
    if (end > strs.len) return error.MalformedData;
    if (!isUtf8Boundary(strs, off) or !isUtf8Boundary(strs, end)) return error.MalformedData;
}

fn checkStrRef(strs: []const u8, r: Ref) LoadError!void {
    const range = r.get() orelse return;
    try checkStrRange(strs, range.off, range.len);
}

fn checkSlots128(u16s: []const u16, off: u32, comptime ok: anytype, ctx: anytype) LoadError!void {
    const start: usize = off;
    const end = std.math.add(usize, start, schema.block_size) catch return error.MalformedData;
    if (end > u16s.len) return error.MalformedData;
    for (u16s[start..end]) |v| {
        if (v != schema.empty_u16 and !ok(ctx, v)) return error.MalformedData;
    }
}

fn checkCharTable(pools: *const Pools, t: schema.CharTableRec, comptime ok: anytype, ctx: anytype) LoadError!void {
    // `getRawBrahmic` assumes ASCII (block 0) never matches `primary_block_id`.
    if (t.primary_block_id == 0) return error.MalformedData;
    try checkSlots128(pools.u16s, t.ascii, ok, ctx);
    try checkSlots128(pools.u16s, t.primary_block, ok, ctx);
    try checkRefRange(t.extra_blocks, pools.blocks.len);
    for (pools.blockSlice(t.extra_blocks)) |b| {
        try checkSlots128(pools.u16s, b.values, ok, ctx);
    }
}

fn checkBelow(limit: usize, v: u16) bool {
    return v < limit;
}

const CombinedLimits = struct { maps: usize, kramas: usize };

fn checkCombined(lim: CombinedLimits, v: u16) bool {
    if (v == schema.skip_char_tag) return true;
    if ((v & schema.direct_krama_flag) != 0) {
        return (v & ~schema.direct_krama_flag) < lim.kramas;
    }
    return v < lim.maps;
}

fn checkHashTable(u16s: []const u16, t: Table, records: usize) LoadError![]const u16 {
    const r = try tableRange(t, u16s.len);
    const slots = u16s[r.off..r.end];
    if (slots.len == 0) return slots;
    if (!std.math.isPowerOfTwo(slots.len)) return error.MalformedData;
    var has_empty = false;
    for (slots) |v| {
        if (v == 0) has_empty = true;
        if (v > records) return error.MalformedData;
    }
    if (!has_empty) return error.MalformedData;
    return slots;
}

fn checkTransitions(maps: []const schema.CompactMapEntry, overflow: schema.Overflow) LoadError!void {
    const pools = overflow.pools;
    for (maps) |e| {
        if (e.t0_char != schema.CompactMapEntry.no_char and e.t0_target >= maps.len) return error.MalformedData;
        if (e.t1_char != schema.CompactMapEntry.no_char and e.t1_target >= maps.len) return error.MalformedData;
        if (e.overflow_idx == schema.empty_u16) continue;
        if (e.overflow_idx >= overflow.recs.len) return error.MalformedData;
        const r = overflow.recs[e.overflow_idx];
        if ((r.d & schema.overflow_table_flag) == 0) {
            const off: usize = r.a;
            const end = std.math.add(usize, off, r.b) catch return error.MalformedData;
            if (end > pools.ov_targets.len) return error.MalformedData;
            for (pools.ov_targets[off..end]) |t| {
                if (t >= maps.len) return error.MalformedData;
            }
        } else {
            try checkCharTable(pools, r.charTableRec(), checkBelow, maps.len);
        }
    }
}

fn scriptTypeOf(v: u32) ?schema.CustomOptionScriptType {
    return switch (v) {
        1 => .brahmic,
        2 => .other,
        3 => .all,
        else => null,
    };
}

/// Validates a `lipi_data.bin` buffer `b` and populates `out` with zero-copy views into `b`.
/// `out` must stay pinned at its address while used (views store `&out.pools`).
pub fn loadFromBytes(b: []align(8) const u8, out: *LipiData) LoadError!void {
    if (b.len < header_size) return error.WrongLength;
    if (!std.mem.eql(u8, b[0..8], magic)) return error.InvalidMagic;
    if (readU32(b, 8) != format_version) return error.UnsupportedVersion;
    if (readU32(b, 12) != b.len) return error.WrongLength;

    const strs = try sectionBytes(b, Sec.strs, 1);
    if (!std.unicode.utf8ValidateSlice(strs)) return error.InvalidUtf8;
    if (strs.len < 8 or !std.mem.eql(u8, strs[strs.len - 8 ..], "\x00\x00\x00\x00\x00\x00\x00\x00")) {
        return error.MalformedData;
    }

    const pools = &out.pools;
    pools.* = .{
        .strs = strs,
        .i16s = try castSection(i16, b, Sec.i16s),
        .u16s = try castSection(u16, b, Sec.u16s),
        .refs = try castSection(Ref, b, Sec.refs),
        .blocks = try castSection(schema.BlockRec, b, Sec.blocks),
        .ov_chars = try castSection(u32, b, Sec.ov_chars),
        .ov_targets = try castSection(u16, b, Sec.ov_targets),
        .rules = try castSection(schema.RuleRec, b, Sec.rules),
    };

    if (pools.ov_chars.len != pools.ov_targets.len) return error.MalformedData;
    for (pools.ov_chars) |c| {
        if (c > 0x10FFFF or (c >= 0xD800 and c <= 0xDFFF)) return error.MalformedData;
    }

    // Validate enum bytes before casting sections holding enums.
    {
        const km_bytes = try sectionBytes(b, Sec.krama_meta, @sizeOf(schema.KramaMeta));
        var i: usize = 0;
        while (i < km_bytes.len) : (i += @sizeOf(schema.KramaMeta)) {
            if (km_bytes[i + 3] > 4) return error.InvalidRecord;
        }
        const lm_bytes = try sectionBytes(b, Sec.list_meta, @sizeOf(schema.ListMeta));
        i = 0;
        while (i < lm_bytes.len) : (i += @sizeOf(schema.ListMeta)) {
            if (lm_bytes[i] > 4) return error.InvalidRecord;
        }
        const cm_bytes = try sectionBytes(b, Sec.compact_maps, @sizeOf(schema.CompactMapEntry));
        i = 0;
        while (i < cm_bytes.len) : (i += @sizeOf(schema.CompactMapEntry)) {
            if (cm_bytes[i + 22] > 2) return error.InvalidRecord;
        }
    }

    const krama_meta = try castSection(schema.KramaMeta, b, Sec.krama_meta);
    const list_meta = try castSection(schema.ListMeta, b, Sec.list_meta);
    const compact_maps = try castSection(schema.CompactMapEntry, b, Sec.compact_maps);
    const map_text_off = try castSection(u16, b, Sec.map_text_off);
    const map_text_len = try sectionBytes(b, Sec.map_text_len, 1);
    const map_krama = try castSection(u16, b, Sec.map_krama);
    const ov_recs = try castSection(schema.OverflowRec, b, Sec.ov_recs);
    const customs = try castSection(schema.CustomRec, b, Sec.customs);
    const script_recs = try castSection(schema.ScriptRec, b, Sec.scripts_sec);
    const option_recs = try castSection(schema.OptionRec, b, Sec.options);

    if (script_recs.len != scripts.count) return error.OutOfSync;
    if (map_text_off.len != map_text_len.len or map_text_off.len != map_krama.len or map_text_off.len != compact_maps.len) {
        return error.MalformedData;
    }

    // Check every krama text is in bounds, on UTF-8 boundaries, and has >= 8 bytes readable
    // (the fast 8-byte unaligned load relies on `text_offset + 8 <= strs.len`).
    for (krama_meta) |m| {
        const off: usize = m.text_offset;
        try checkStrRange(strs, off, m.text_len);
        if (off + 8 > strs.len) return error.MalformedData;
    }
    for (map_text_off, map_text_len) |off, len| {
        try checkStrRange(strs, off, len);
    }
    for (map_krama) |v| {
        if (v == schema.map_krama_none) continue;
        if ((v & schema.map_krama_ref) == 0) {
            if (v >= schema.single_krama_table.len) return error.MalformedData;
        } else {
            const idx: usize = v & ~schema.map_krama_ref;
            if (idx >= pools.refs.len) return error.MalformedData;
            const r = pools.refs[idx];
            if (r.get() == null) return error.MalformedData;
            try checkRefRange(r, pools.i16s.len);
        }
    }
    for (customs) |c| {
        try checkStrRef(strs, c.text);
    }

    var normal_kramas: usize = 0;
    for (script_recs) |s| {
        try checkStrRef(strs, s.name);
        if (std.mem.eql(u8, pools.str(s.name), "Normal")) {
            normal_kramas = s.kramas.len;
            break;
        }
    }

    for (script_recs, &out.script_data, 0..) |s, *dst, i| {
        try checkStrRef(strs, s.name);
        const script_name = pools.str(s.name);
        if (!std.mem.eql(u8, script_name, scripts.script_names[i]) or s.id != scripts.script_ids[i]) {
            return error.OutOfSync;
        }
        try checkStrRef(strs, s.halant);
        try checkStrRef(strs, s.nuqta);
        try checkStrRef(strs, s.schwa_character);

        const kr = try tableRange(s.kramas, krama_meta.len);
        const mr = try tableRange(s.maps, compact_maps.len);
        const tr = try tableRange(s.typing_maps, compact_maps.len);
        const ovr = try tableRange(s.ov_recs, ov_recs.len);
        const cr = try tableRange(s.customs, customs.len);
        const lr = try tableRange(s.lists, list_meta.len);

        const overflow: schema.Overflow = .{ .recs = ov_recs[ovr.off..ovr.end], .pools = pools };
        const script_maps = compact_maps[mr.off..mr.end];
        const script_typing_maps = compact_maps[tr.off..tr.end];
        const script_kramas = krama_meta[kr.off..kr.end];

        try checkTransitions(script_maps, overflow);
        try checkTransitions(script_typing_maps, overflow);

        const krama_hash = try checkHashTable(pools.u16s, s.krama_hash, script_kramas.len);
        const map_hash = try checkHashTable(pools.u16s, s.map_hash, script_maps.len);
        const typing_hash = try checkHashTable(pools.u16s, s.typing_hash, script_typing_maps.len);
        const custom_hash = try checkHashTable(pools.u16s, s.custom_hash, cr.end - cr.off);

        try checkCharTable(pools, s.krama_chars, checkBelow, script_kramas.len);
        try checkCharTable(pools, s.map_chars, checkBelow, script_maps.len);
        try checkCharTable(pools, s.typing_chars, checkBelow, script_typing_maps.len);
        try checkCharTable(pools, s.combined_chars, checkCombined, CombinedLimits{ .maps = script_maps.len, .kramas = script_kramas.len });
        try checkCharTable(pools, s.typing_combined_chars, checkCombined, CombinedLimits{ .maps = script_typing_maps.len, .kramas = normal_kramas });

        const kind: ScriptData.Kind = if (s.kind == 1)
            .{ .brahmic = .{
                .schwa_property = s.schwa_property != 0,
                .halant = pools.str(s.halant),
                .nuqta = pools.optStr(s.nuqta),
            } }
        else if (s.kind == 2)
            .{ .other = .{
                .schwa_character = pools.str(s.schwa_character),
            } }
        else
            return error.InvalidRecord;

        dst.* = .{
            .script_name = script_name,
            .script_id = scripts.script_ids[i],
            .kind = kind,
            .text_to_krama_map = .{
                .compact = script_maps,
                .text_off = map_text_off[mr.off..mr.end],
                .text_len = map_text_len[mr.off..mr.end],
                .krama_col = map_krama[mr.off..mr.end],
                .overflow = overflow,
                .pools = pools,
            },
            .typing_text_to_krama_map = .{
                .compact = script_typing_maps,
                .text_off = map_text_off[tr.off..tr.end],
                .text_len = map_text_len[tr.off..tr.end],
                .krama_col = map_krama[tr.off..tr.end],
                .overflow = overflow,
                .pools = pools,
            },
            .custom_script_chars_arr = .{
                .recs = customs[cr.off..cr.end],
                .pools = pools,
            },
            .krama_text_char_lookup = pools.charTable(s.krama_chars),
            .text_to_krama_char_lookup = pools.charTable(s.map_chars),
            .typing_text_to_krama_char_lookup = pools.charTable(s.typing_chars),
            .combined_char_lookup = pools.charTable(s.combined_chars),
            .typing_combined_char_lookup = pools.charTable(s.typing_combined_chars),
            .krama_hash = krama_hash,
            .map_hash = map_hash,
            .typing_hash = typing_hash,
            .custom_hash = custom_hash,
            .compact_map = script_maps,
            .compact_typing_map = script_typing_maps,
            .overflow_transitions = overflow,
            .dead_consonant_sign_index = if (s.dead_consonant_sign >= 0) blk: {
                const idx: usize = @intCast(s.dead_consonant_sign);
                if (idx >= script_maps.len) return error.MalformedData;
                break :blk idx;
            } else null,
            .krama_text_blob = strs,
            .krama_meta = script_kramas,
            .list_meta = list_meta[lr.off..lr.end],
        };
    }

    if (option_recs.len != CustomOptions.keys.len) return error.OutOfSync;
    for (option_recs, &out.custom_options, CustomOptions.keys) |o, *dst, expected_key| {
        try checkStrRef(strs, o.key);
        const k = pools.str(o.key);
        if (!std.mem.eql(u8, k, expected_key)) return error.OutOfSync;

        try checkRefRange(o.from_script_name, pools.refs.len);
        if (pools.refSlice(o.from_script_name)) |rs| {
            for (rs) |r| try checkStrRef(strs, r);
        }
        try checkRefRange(o.to_script_name, pools.refs.len);
        if (pools.refSlice(o.to_script_name)) |rs| {
            for (rs) |r| try checkStrRef(strs, r);
        }
        try checkRefRange(o.rules, pools.rules.len);
        const opt_rules: []const schema.RuleRec = if (o.rules.get()) |rr| pools.rules[rr.off..][0..rr.len] else &.{};
        for (opt_rules) |*r| {
            try checkRefRange(r.prev, pools.i16s.len);
            try checkRefRange(r.following, pools.i16s.len);
            try checkRefRange(r.replace_with, pools.i16s.len);
            try checkRefRange(r.to_replace, pools.refs.len);
            if (pools.refSlice(r.to_replace)) |groups| {
                for (groups) |g| try checkRefRange(g, pools.i16s.len);
            }
            try checkStrRef(strs, r.replace_text);
        }

        dst.* = .{
            .key = k,
            .from_script_name = if (pools.refSlice(o.from_script_name)) |rs| .{ .refs = rs, .pools = pools } else null,
            .from_script_type = scriptTypeOf(o.from_script_type),
            .to_script_name = if (pools.refSlice(o.to_script_name)) |rs| .{ .refs = rs, .pools = pools } else null,
            .to_script_type = scriptTypeOf(o.to_script_type),
            .rules = opt_rules,
            .pools = pools,
        };
    }
}

// ---- tests ----

const testing = std.testing;

test "hashText matches lipi_data_bin.ts" {
    const cases = [_]struct { []const u8, u32 }{
        .{ "", 0x5db4_a501 },
        .{ "a", 0xa6ee_99dd },
        .{ "kSh", 0x562b_8cf1 },
        .{ "क", 0x2d20_12ca },
        .{ "क्ष", 0xfce5_db01 },
        .{ "abcdefgh", 0xac45_4285 },
        .{ "𑀓", 0x9ed3_c981 },
        .{ "all_to_normal:replace_avagraha_with_a", 0x0c02_90a1 },
    };
    for (cases) |c| {
        try testing.expectEqual(c[1], schema.hashText(c[0]));
    }
}

test "all scripts load in place with zero heap allocations" {
    const data = get();
    for (scripts.script_names, 0..) |n, i| {
        const script: scripts.Script = @fromBackingInt(@intCast(i));
        const d = data.get(script);
        try testing.expectEqualStrings(n, d.script_name);
        try testing.expectEqual(script.id(), d.script_id);
    }
    try testing.expectEqual(data, get());
}

test "lookups agree with linear scan (first index wins) across every script" {
    const data = get();
    for (0..scripts.count) |si| {
        const d = &data.script_data[si];
        for (0..d.krama_meta.len) |i| {
            const t = d.kramaTextOfIndex(i);
            const first = for (0..d.krama_meta.len) |j| {
                if (std.mem.eql(u8, d.kramaTextOfIndex(j), t)) break j;
            } else unreachable;
            try testing.expectEqual(@as(?usize, first), d.kramaIndexOfText(t));
        }
        for ([_]bool{ false, true }) |typing_flag| {
            const map = if (typing_flag) d.typing_text_to_krama_map else d.text_to_krama_map;
            for (0..map.len()) |i| {
                const t = map.text(i);
                const first = for (0..map.len()) |j| {
                    if (std.mem.eql(u8, map.text(j), t)) break j;
                } else unreachable;
                try testing.expectEqual(@as(?usize, first), d.textToKramaMapIndex(t, typing_flag));
            }
        }
        const customs = d.custom_script_chars_arr;
        for (0..customs.len()) |i| {
            const t = customs.text(i);
            const first = for (0..customs.len()) |j| {
                if (std.mem.eql(u8, customs.text(j), t)) break j;
            } else unreachable;
            try testing.expectEqual(@as(?usize, first), d.customScriptCharIndexOfText(t));
        }
        try testing.expectEqual(@as(?usize, null), d.kramaIndexOfText("\u{10FFFF}xyz"));
    }
}

test "the Tamil anusvAra is the dead consonant sign" {
    const tamil = get().get(.tamil);
    const i = tamil.dead_consonant_sign_index.?;
    try testing.expectEqualStrings("ம்", tamil.text_to_krama_map.text(i));
    try testing.expectEqual(@as(?usize, null), get().get(.devanagari).dead_consonant_sign_index);
}

fn damagedCopy(gpa: std.mem.Allocator) ![]align(8) u8 {
    const buf = try gpa.alignedAlloc(u8, .@"8", lipi_data_bytes.len);
    @memcpy(buf, &lipi_data_bytes);
    return buf;
}

fn sectionAt(b: []const u8, index: usize) struct { off: usize, count: usize } {
    return .{ .off = readU32(b, 16 + index * 8), .count = readU32(b, 20 + index * 8) };
}

test "loadFromBytes rejects damaged copies cleanly" {
    const gpa = testing.allocator;
    var out: LipiData = undefined;

    // Unchanged copy succeeds
    {
        const b = try damagedCopy(gpa);
        defer gpa.free(b);
        try loadFromBytes(b, &out);
        try testing.expectEqualStrings("Devanagari", out.script_data[0].script_name);
    }
    // Bad magic
    {
        const b = try damagedCopy(gpa);
        defer gpa.free(b);
        b[0] = 'X';
        try testing.expectError(error.InvalidMagic, loadFromBytes(b, &out));
    }
    // Unsupported version
    {
        const b = try damagedCopy(gpa);
        defer gpa.free(b);
        b[8] = 3;
        try testing.expectError(error.UnsupportedVersion, loadFromBytes(b, &out));
    }
    // Truncated file
    {
        const b = try damagedCopy(gpa);
        defer gpa.free(b);
        try testing.expectError(error.WrongLength, loadFromBytes(b[0 .. b.len - 8], &out));
    }
    // Section out of bounds
    {
        const b = try damagedCopy(gpa);
        defer gpa.free(b);
        @memset(b[20 + Sec.i16s * 8 ..][0..4], 0xff);
        try testing.expectError(error.SectionOutOfBounds, loadFromBytes(b, &out));
    }
    // Invalid enum byte
    {
        const b = try damagedCopy(gpa);
        defer gpa.free(b);
        const s = sectionAt(b, Sec.krama_meta);
        b[s.off + 3] = 9;
        try testing.expectError(error.InvalidRecord, loadFromBytes(b, &out));
    }
    // Krama text in trailing NUL bytes (8-byte read would overrun)
    {
        const b = try damagedCopy(gpa);
        defer gpa.free(b);
        const strs_s = sectionAt(b, Sec.strs);
        const km_s = sectionAt(b, Sec.krama_meta);
        std.mem.writeInt(u16, b[km_s.off..][0..2], @intCast(strs_s.count - 3), .little);
        b[km_s.off + 2] = 0;
        try testing.expectError(error.MalformedData, loadFromBytes(b, &out));
    }
    // Inline map_krama past table
    {
        const b = try damagedCopy(gpa);
        defer gpa.free(b);
        const mk_s = sectionAt(b, Sec.map_krama);
        std.mem.writeInt(u16, b[mk_s.off..][0..2], 300, .little);
        try testing.expectError(error.MalformedData, loadFromBytes(b, &out));
    }
    // Full hash table (no empty slot)
    {
        const b = try damagedCopy(gpa);
        defer gpa.free(b);
        const sc_s = sectionAt(b, Sec.scripts_sec);
        const u16_s = sectionAt(b, Sec.u16s);
        var found = false;
        for (0..sc_s.count) |i| {
            const at = sc_s.off + i * 192 + 88;
            const off = readU32(b, at);
            const len = readU32(b, at + 4);
            if (len > 0) {
                for (0..len) |j| {
                    const slot_at = u16_s.off + (off + j) * 2;
                    if (b[slot_at] == 0 and b[slot_at + 1] == 0) {
                        std.mem.writeInt(u16, b[slot_at..][0..2], 1, .little);
                    }
                }
                found = true;
                break;
            }
        }
        try testing.expect(found);
        try testing.expectError(error.MalformedData, loadFromBytes(b, &out));
    }
    // Trie transition out of bounds
    {
        const b = try damagedCopy(gpa);
        defer gpa.free(b);
        const cm_s = sectionAt(b, Sec.compact_maps);
        var patched = false;
        for (0..cm_s.count) |i| {
            const at = cm_s.off + i * 24;
            if (readU32(b, at) != schema.CompactMapEntry.no_char) {
                std.mem.writeInt(u16, b[at + 8 ..][0..2], 0xfff0, .little);
                patched = true;
                break;
            }
        }
        try testing.expect(patched);
        try testing.expectError(error.MalformedData, loadFromBytes(b, &out));
    }
}
