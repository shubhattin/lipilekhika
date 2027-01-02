//! Reading the script data: `src/generated/script_data.txt`, written by `bun run make-script-data`
//! (`write_js_script_data` of `make_output_script_data.ts`) in the encoding that the JS package,
//! the Rust crate and the Go module embed too.
//!
//! A script is decoded and its lookup tables are built on its first use, in static storage (`Pool`):
//! nothing is allocated, so it can not fail, and only the memory of the scripts that are used is
//! touched. The lines are, in this order: the alphabet and its two lists of offsets, a script each, a
//! typing map each and a custom option each. What is small is read at compile time.

const std = @import("std");
const builtin = @import("builtin");
const scripts = @import("../scripts.zig");
const Script = scripts.Script;
const CustomOptions = @import("../custom_options.zig").CustomOptions;
const char_table = @import("char_table.zig");
const CharIndexTable = char_table.CharIndexTable;
const usual_chars = @import("usual_chars.zig");
const data = @import("data.zig");
const Entry = data.Entry;
const ListKind = data.ListKind;
const Map = data.Map;
const Rule = data.Rule;
const ScriptData = data.ScriptData;
const TypingMap = data.TypingMap;

const text = @embedFile("../generated/script_data.txt");

const first_script = 3;
const first_typing_map = first_script + scripts.count;
const first_option = lines.len - CustomOptions.keys.len;
const typing_map_count = first_option - first_typing_map;

const lines = blk: {
    @setEvalBranchQuota(10 * text.len);
    var result: [std.mem.countScalar(u8, text, '\n') + 1][]const u8 = undefined;
    var rest = std.mem.splitScalar(u8, text, '\n');
    for (&result) |*line| line.* = rest.next().?;
    break :blk result;
};

/// The lines of the scripts and typing maps, which are read when the program runs: only these are in
/// it
const decoded_lines = blk: {
    const start = lines[first_script].ptr - text;
    const last = lines[first_option - 1];
    const decoded: [last.ptr + last.len - lines[first_script].ptr]u8 = text[start..][0 .. last.ptr + last.len - lines[first_script].ptr].*;
    var result: [first_option - first_script][]const u8 = undefined;
    for (&result, lines[first_script..first_option]) |*line, l| {
        line.* = decoded[l.ptr - lines[first_script].ptr ..][0..l.len];
    }
    break :blk result;
};
const script_lines = decoded_lines[0..scripts.count];
const typing_map_lines = decoded_lines[scripts.count..];

// ---- the static storage ----

/// Lists that are filled once and never freed: each one is made at the end of `items`.
fn Pool(comptime T: type, comptime capacity: usize) type {
    return struct {
        var items: [capacity]T = undefined;
        var used: usize = 0;

        /// The room that is left. What is used of it is kept with `take`.
        fn rest() []T {
            return items[used..];
        }

        fn take(len: usize) []T {
            defer used += len;
            return items[used..][0..len];
        }
    };
}

// The capacities are exactly what all scripts and typing maps need together. The test "the pools
// have the size of the data" gives the new ones when the data changes.
const texts = Pool(u8, 10_811);
const krama_lists = Pool(i16, 378);
const entry_pool = Pool(Entry, 2099);
const entry_items = Pool(usual_chars.EntryItem, 1135);
const longer_lists = Pool(data.Longer, 1328);
const other_chars = Pool(char_table.OtherChar, 391);
const custom_chars = Pool(data.CustomChar, 146);

/// Whether something is decoded. Everything of one is written before it is `true`.
pub const Ready = std.atomic.Value(bool);

/// Only one thread decodes at a time, which takes some 10 µs: the others wait for it.
var is_decoding: std.atomic.Value(bool) = .init(false);

/// Makes what `ready` is about with `make(args)`, once
pub fn once(ready: *Ready, comptime make: anytype, args: anytype) void {
    @branchHint(.cold);
    while (is_decoding.swap(true, .acquire)) {
        if (builtin.single_threaded) unreachable;
        std.atomic.spinLoopHint();
        std.Thread.yield() catch {};
    }
    defer is_decoding.store(false, .release);
    if (ready.load(.acquire)) return;
    @call(.auto, make, args);
    ready.store(true, .release);
}

// ---- reading the text ----

/// The fields of a record, a missing one is empty
fn fields(comptime count: usize, record: []const u8, separator: u8) [count][]const u8 {
    var rest = record;
    var result: [count][]const u8 = undefined;
    for (&result) |*field| field.* = nextItem(&rest, separator) orelse "";
    return result;
}

/// The item that a list starts with, which is taken from it (an empty text is no list)
fn nextItem(list: *[]const u8, separator: u8) ?[]const u8 {
    if (list.len == 0) return null;
    const end = std.mem.findScalar(u8, list.*, separator) orelse list.len;
    defer list.* = list.*[@min(end + 1, list.len)..];
    return list.*[0..end];
}

/// A number, `null` for an empty text
fn number(digits: []const u8) ?u16 {
    if (digits.len == 0) return null;
    var value: u16 = 0;
    for (digits) |digit| value = value * 10 + (digit - '0');
    return value;
}

/// The list of one krama, empty if there is none (`-1`)
pub inline fn oneKrama(krama: i16) []const i16 {
    const all = comptime blk: {
        var kramas: [data.krama_count]i16 = undefined;
        for (&kramas, 0..) |*k, i| k.* = i;
        break :blk kramas;
    };
    return if (krama < 0) &.{} else all[@intCast(krama)..][0..1];
}

/// A krama of a list (`-1`: there is none)
fn kramaOf(item: []const u8) i16 {
    return if (item[0] == '-') -1 else @intCast(number(item).?);
}

/// A list of kramas
fn kramaList(list: []const u8) []const i16 {
    if (list.len == 0) return &.{};
    if (std.mem.findScalar(u8, list, '/') == null) {
        const krama = kramaOf(list);
        return if (krama == -1) &.{-1} else oneKrama(krama);
    }
    const kramas = krama_lists.rest();
    var count: usize = 0;
    var rest = list;
    while (nextItem(&rest, '/')) |item| : (count += 1) kramas[count] = kramaOf(item);
    return krama_lists.take(count);
}

fn kindOf(field: []const u8) ListKind {
    return if (field.len == 0) .none else @fromBackingInt(field[0] - '0');
}

/// The kind of a text which is read as `kramas`
fn kindOfKramas(kramas: []const i16) ListKind {
    var first: ?ListKind = null;
    var last: ListKind = .none;
    var has: std.EnumSet(ListKind) = .empty;
    for (kramas) |krama| {
        if (krama == -1) continue;
        last = .ofKrama(krama);
        if (first == null) first = last;
        has.insert(last);
    }
    if (has.contains(.matra) and has.contains(.vyanjana)) return .anya;
    return if (has.contains(.none)) last else first orelse .none;
}

/// The character that a text is, `no_char` if it is not one
fn singleChar(s: []const u8) u21 {
    return if (s.len != 0 and lastCharStart(s) == 0) decodeValid(s) else data.no_char;
}

fn lastCharStart(s: []const u8) usize {
    var start = s.len - 1;
    while (s[start] & 0xc0 == 0x80) start -= 1;
    return start;
}

/// The first character of a text of the data
fn decodeValid(s: []const u8) u21 {
    return std.unicode.utf8Decode(s[0 .. std.unicode.utf8ByteSequenceLength(s[0]) catch unreachable]) catch unreachable;
}

/// The places in the block of a script that a character of the alphabet stands for (`0xff`: it is
/// not in the alphabet): on its own, and after a `~`
const offsets: [2][0x80]u8 = blk: {
    @setEvalBranchQuota(10_000);
    var result: [2][0x80]u8 = @splat(@splat(0xff));
    for (&result, lines[1..3]) |*table, list| {
        var rest: []const u8 = list;
        var i: usize = 0;
        while (nextItem(&rest, ',')) |offset| : (i += 1) table[lines[0][i]] = number(offset).?;
    }
    break :blk result;
};

/// A text of a script whose block starts at `block` (`0`: it is not encoded): a character of the
/// block is one of the alphabet, or `~` and one, and `` ` `` is before a character which is not
fn decodeText(encoded: []const u8, block: u32) []const u8 {
    if (block == 0) return encoded;
    const out = texts.rest();
    var len: usize = 0;
    var i: usize = 0;
    while (i < encoded.len) : (i += 1) {
        const table: ?*const [0x80]u8 = switch (encoded[i]) {
            '`' => null,
            '~' => &offsets[1],
            else => &offsets[0],
        };
        if (table != &offsets[0]) i += 1;
        const c = encoded[i];
        if (table != null and c < 0x80 and table.?[c] != 0xff) {
            len += std.unicode.utf8Encode(@intCast(block + table.?[c]), out[len..]) catch unreachable;
        } else {
            // (the bytes of another character, one by one)
            out[len] = c;
            len += 1;
        }
    }
    return texts.take(len);
}

// ---- the maps ----

/// The entries of a map that is made, in the order of their texts, at the end of their pool
const Entries = struct {
    len: usize = 0,

    fn items(entries: Entries) []Entry {
        return entry_pool.rest()[0..entries.len];
    }

    /// Adds an entry, it takes the place of one with the same text
    fn insert(entries: *Entries, entry: Entry) void {
        const index, const is_found = Map.search(entries.items(), entry.text);
        if (!is_found) {
            entries.len += 1;
            const list = entries.items();
            @memmove(list[index + 1 ..], list[index .. list.len - 1]);
        }
        entries.items()[index] = entry;
    }

    fn has(entries: Entries, s: []const u8) bool {
        return Map.search(entries.items(), s)[1];
    }

    /// Adds `text:krama/krama:kind:custom,...`, the parts after the text may be missing or empty
    fn read(entries: *Entries, list: []const u8, block: u32) void {
        var rest = list;
        while (nextItem(&rest, ',')) |item| {
            const entry_text, const krama, const kind, const custom = fields(4, item, ':');
            entries.insert(.{
                .text = decodeText(entry_text, block),
                .krama = kramaList(krama),
                .has_krama = krama.len != 0,
                .kind = kindOf(kind),
                .custom = if (number(custom)) |index| @intCast(index) else Entry.no_custom,
            });
        }
    }
};

/// The kramas of a script in the order of their texts (the first one of each text)
const KramaIndex = struct {
    krama_texts: *const [data.krama_count][]const u8,
    sorted: [data.krama_count]u8,
    len: usize,

    fn init(index: *KramaIndex, krama_texts: *const [data.krama_count][]const u8) void {
        index.krama_texts = krama_texts;
        index.len = 0;
        for (krama_texts, 0..) |krama_text, krama| {
            const at, const is_found = index.search(krama_text);
            if (is_found) continue;
            @memmove(index.sorted[at + 1 .. index.len + 1], index.sorted[at..index.len]);
            index.sorted[at] = @intCast(krama);
            index.len += 1;
        }
    }

    fn search(index: *const KramaIndex, s: []const u8) struct { usize, bool } {
        var low: usize = 0;
        var high = index.len;
        while (low < high) {
            const middle = (low + high) / 2;
            switch (std.mem.order(u8, index.krama_texts[index.sorted[middle]], s)) {
                .lt => low = middle + 1,
                .gt => high = middle,
                .eq => return .{ middle, true },
            }
        }
        return .{ low, false };
    }

    /// `-1` if no krama has the text
    fn get(index: *const KramaIndex, s: []const u8) i16 {
        const at, const is_found = index.search(s);
        return if (is_found) index.sorted[at] else -1;
    }
};

/// - `krama_index`: of the script the texts are in (`Normal` for the keys of a typing map)
fn buildMap(map: *Map, entries: Entries, krama_index: *const KramaIndex, block: u32) void {
    const list = entry_pool.take(entries.len);
    map.entries = list;
    map.chars.init(block, other_chars.rest());
    // blank spaces and punctuation
    for (" \n\r\t,!@?%") |c| map.chars.add(c, char_table.skip_char_tag);
    for (list, 0..) |*entry, i| {
        if (entry.text.len == 0) continue;
        if (!entry.has_krama) entry.krama = oneKrama(krama_index.get(entry.text));
        if (entry.kind == .none) entry.kind = kindOfKramas(entry.krama);
        if (lastCharStart(entry.text) == 0) {
            entry.is_char = true;
            map.chars.add(decodeValid(entry.text), @intCast(i));
        }
        // in the order of the texts all that start with this one come right after it
        const longer = longer_lists.rest();
        var count: usize = 0;
        for (list[i + 1 ..], i + 1..) |*other, index| {
            if (!std.mem.startsWith(u8, other.text, entry.text)) break;
            if (lastCharStart(other.text) != entry.text.len) continue;
            longer[count] = .{ .c = decodeValid(other.text[entry.text.len..]), .entry = @intCast(index) };
            count += 1;
        }
        entry.longer = longer_lists.take(count);
    }
    for (krama_index.krama_texts, 0..) |krama_text, krama| {
        const c = singleChar(krama_text);
        if (c != data.no_char) map.chars.add(c, @as(u16, @intCast(krama)) | char_table.direct_krama_flag);
    }
    // (a letter in some romanization schemes)
    map.chars.add('~', char_table.skip_char_tag);
    _ = other_chars.take(map.chars.others.len);
}

/// The block of the characters of a script without one of its own: Latin Extended Additional, of
/// the romanizations (ṛ ṭ ḍ ṇ ṣ ...)
const default_block = 0x1e00;

// ---- the scripts ----

var script_data: [scripts.count]ScriptData = undefined;
var script_data_ready: [scripts.count]Ready = @splat(.init(false));

/// The data of a script, decoded on its first use
pub inline fn getScriptData(script: Script) *const ScriptData {
    const index = @backingInt(script);
    if (!script_data_ready[index].load(.acquire)) {
        once(&script_data_ready[index], readScript, .{ &script_data[index], script });
    }
    return &script_data[index];
}

/// `flags block typing_map kramas entries` (flags: `0` not a brahmic script, `1`, `2` with the
/// schwa property, `3` and `4` the same without letters for the vocalic r and l)
fn readScript(result: *ScriptData, script: Script) void {
    const flags, const block_digits, const typing_map, const krama_texts, const entry_texts =
        fields(5, script_lines[@backingInt(script)], ' ');
    const is_brahmic = flags[0] != '0';
    var encoded_block: u32 = 0;
    for (block_digits) |digit| encoded_block = (encoded_block << 4) | (std.fmt.charToDigit(digit, 16) catch unreachable);

    result.script = script;
    result.is_brahmic = is_brahmic;
    result.schwa_property = flags[0] == '2' or flags[0] == '4';
    result.typing_map = if (number(typing_map)) |index| @intCast(index) else null;
    result.krama_texts = fields(data.krama_count, decodeText(krama_texts, encoded_block), ',');
    result.halant = if (is_brahmic) result.krama_texts[data.krama_halant] else "";
    result.nuqta = if (is_brahmic) result.krama_texts[data.krama_nuqta] else "";
    result.halant_char = singleChar(result.halant);
    result.nuqta_char = singleChar(result.nuqta);

    var krama_index: KramaIndex = undefined;
    krama_index.init(&result.krama_texts);
    var entries: Entries = .{};
    entries.read(entry_texts, encoded_block);
    // Two kinds of entries are not in the text, as they can be made here:
    // - the krama texts of more than one character (but the ones of the vocalic r and l of the
    //   scripts without letters for them: Tamil ரு is ர + ு)
    // - the starts of longer texts (`a` of `ai`), needed to get to these
    const has_vocalic = flags[0] <= '2';
    for (&result.krama_texts, 0..) |krama_text, krama| {
        if (!has_vocalic and krama >= 37 and krama <= 44) continue;
        if (krama_text.len != 0 and lastCharStart(krama_text) != 0) _ = addMissing(&entries, &krama_index, krama_text);
    }
    var i: usize = 0;
    while (i < entries.len) : (i += 1) {
        var start = entries.items()[i].text;
        while (true) {
            start = start[0..lastCharStart(start)];
            if (start.len == 0 or !addMissing(&entries, &krama_index, start)) break;
            // (it went in before its text)
            i += 1;
        }
    }

    const block = if (encoded_block == 0) default_block else encoded_block;
    buildMap(&result.map, entries, &krama_index, block);
    result.krama_chars.init(block, other_chars.rest());
    for (&result.krama_texts, 0..) |krama_text, krama| {
        const c = singleChar(krama_text);
        if (c != data.no_char) result.krama_chars.add(c, @intCast(krama));
    }
    _ = other_chars.take(result.krama_chars.others.len);
    result.dead_consonant_sign = 0;
    if (is_brahmic) for (result.map.entries, 0..) |*entry, index| {
        if (isDeadConsonantSign(result, entry)) {
            result.dead_consonant_sign = @intCast(index);
            break;
        }
    };
    result.usual_chars.init(result, entry_items.take(result.map.entries.len));
}

/// Whether it was missing
fn addMissing(entries: *Entries, krama_index: *const KramaIndex, s: []const u8) bool {
    if (entries.has(s)) return false;
    const krama = krama_index.get(s);
    entries.insert(.{
        .text = s,
        .krama = oneKrama(krama),
        .has_krama = krama != -1,
        .kind = .none,
    });
    return true;
}

fn isDeadConsonantSign(script: *const ScriptData, entry: *const Entry) bool {
    const krama = entry.singleKrama() orelse return false;
    if (ListKind.ofKrama(krama) == .vyanjana or !std.mem.endsWith(u8, entry.text, script.halant)) return false;
    const consonant = singleChar(entry.text[0 .. entry.text.len - script.halant.len]);
    return consonant != data.no_char and ListKind.ofKrama(script.kramaOfChar(consonant)) == .vyanjana;
}

// ---- the typing maps ----

/// (the last one is of `Normal`, without keys)
var typing_maps: [typing_map_count + 1]TypingMap = undefined;
var typing_maps_ready: [typing_map_count + 1]Ready = @splat(.init(false));

/// The typing map of a script (with no keys for `Normal`), built on its first use: only typing and
/// the options with the typing characters read it
pub fn getTypingMap(script: *const ScriptData) *const TypingMap {
    const index: usize = script.typing_map orelse typing_map_count;
    if (!typing_maps_ready[index].load(.acquire)) {
        const normal = getScriptData(.normal);
        once(&typing_maps_ready[index], readTypingMap, .{ &typing_maps[index], normal, index });
    }
    return &typing_maps[index];
}

/// `parent entries customs`: the entries are the ones that differ from the typing map `parent`
fn readTypingMap(result: *TypingMap, normal: *const ScriptData, index: usize) void {
    var entries: Entries = .{};
    result.customs = &.{};
    if (index < typing_map_count) {
        readTypingEntries(&entries, index);
        var rest = fields(3, typing_map_lines[index], ' ')[2];
        const customs = custom_chars.rest();
        var count: usize = 0;
        while (nextItem(&rest, ',')) |item| : (count += 1) {
            const custom_text, const key, const kind = fields(3, item, ':');
            customs[count] = .{ .text = custom_text, .kind = kindOf(kind), .key = number(key) };
        }
        result.customs = custom_chars.take(count);
    }
    var krama_index: KramaIndex = undefined;
    krama_index.init(&normal.krama_texts);
    buildMap(&result.map, entries, &krama_index, default_block);
}

fn readTypingEntries(entries: *Entries, index: usize) void {
    const parent, const own = fields(2, typing_map_lines[index], ' ');
    if (number(parent)) |parent_index| readTypingEntries(entries, parent_index);
    entries.read(own, 0);
}

// ---- the custom options ----

/// The custom options, in `CustomOptions.keys` order: `from to rules`
pub const custom_options: [CustomOptions.keys.len]data.CustomOptionInfo = blk: {
    @setEvalBranchQuota(100_000);
    var result: [CustomOptions.keys.len]data.CustomOptionInfo = undefined;
    for (&result, lines[first_option..]) |*option, line| {
        const from, const to, const rules = fields(3, line, ' ');
        option.* = .{ .from = scriptSet(from), .to = scriptSet(to), .rules = rulesOf(rules) };
    }
    break :blk result;
};

/// The rules of all options together
pub const max_rules = blk: {
    var count = 0;
    for (custom_options) |option| count += option.rules.len;
    break :blk count;
};

/// Script names, and the types `brahmic`, `other` or `all`
fn scriptSet(comptime list: []const u8) u32 {
    var set: u32 = 0;
    var rest = list;
    while (nextItem(&rest, '/')) |item| {
        for (scripts.script_names, lines[first_script..][0..scripts.count], 0..) |name, line, i| {
            const script_type = if (line[0] == '0') "other" else "brahmic";
            for ([_][]const u8{ name, script_type, "all" }) |n| {
                if (std.mem.eql(u8, n, item)) set |= 1 << i;
            }
        }
    }
    return set;
}

/// `prev:<prev>:<following>:<replace_with>` or `direct:<to_replace>:<replace_with>:<replace_text>`
fn rulesOf(comptime list: []const u8) []const Rule {
    var rules: []const Rule = &.{};
    var rest = list;
    while (nextItem(&rest, ';')) |item| {
        const kind, const first, const second, const third = fields(4, item, ':');
        rules = rules ++ .{if (std.mem.eql(u8, kind, "prev")) Rule{ .replace_prev_krama_keys = .{
            .prev = kramaListComptime(first),
            .following = kramaListComptime(second),
            .replace_with = kramaListComptime(third),
        } } else Rule{
            .direct_replace = .{
                .to_replace = kramaListComptime(first),
                .replace_with = kramaListComptime(second),
                .replace_text = copyOf(third),
            },
        }};
    }
    return rules;
}

/// (a slice of the whole text would keep all of it in the program)
fn copyOf(comptime s: []const u8) []const u8 {
    const copy: [s.len]u8 = s[0..s.len].*;
    return &copy;
}

fn kramaListComptime(comptime list: []const u8) []const i16 {
    var kramas: []const i16 = &.{};
    var rest = list;
    while (nextItem(&rest, '/')) |item| kramas = kramas ++ .{kramaOf(item)};
    return kramas;
}

/// Decodes everything now: all scripts and typing maps
pub fn decodeAll() void {
    for (0..scripts.count) |i| _ = getTypingMap(getScriptData(@fromBackingInt(@intCast(i))));
}

// ---- tests ----

const testing = std.testing;

test "the pools have the size of the data" {
    decodeAll();
    var is_exact = true;
    inline for (.{
        .{ "texts", texts },
        .{ "krama_lists", krama_lists },
        .{ "entry_pool", entry_pool },
        .{ "entry_items", entry_items },
        .{ "longer_lists", longer_lists },
        .{ "other_chars", other_chars },
        .{ "custom_chars", custom_chars },
    }) |pool| {
        if (pool[1].used != pool[1].items.len) {
            std.debug.print("the capacity of `{s}` in decode.zig has to be {d}\n", .{ pool[0], pool[1].used });
            is_exact = false;
        }
    }
    try testing.expect(is_exact);
}

test "every krama index is in range, as the loop of the usual characters does not check them" {
    decodeAll();
    for (&script_data) |*script| {
        for (script.map.entries) |*entry| for (entry.krama) |krama| {
            try testing.expect(krama >= -1 and krama < data.krama_count);
        };
        for (script.usual_chars.items) |item| {
            const krama = (item >> usual_chars.krama_shift) & 0xff;
            try testing.expect(krama < data.krama_count or krama >= usual_chars.first_copied);
        }
        // the halant and the nuqta are compared as characters
        try testing.expectEqual(script.halant.len == 0, script.halant_char == data.no_char);
        try testing.expectEqual(script.nuqta.len == 0, script.nuqta_char == data.no_char);
    }
}

test "the lookups find the first index of every text" {
    for (0..scripts.count) |i| {
        const script = getScriptData(@fromBackingInt(@intCast(i)));
        for (script.krama_texts) |krama_text| {
            const c = singleChar(krama_text);
            if (c == data.no_char) continue;
            const first = for (script.krama_texts, 0..) |t, k| {
                if (std.mem.eql(u8, t, krama_text)) break k;
            } else unreachable;
            try testing.expectEqual(first, @as(usize, @intCast(script.kramaOfChar(c))));
        }
        for ([_]*const Map{ &script.map, &getTypingMap(script).map }) |map| {
            for (map.entries, 0..) |*entry, k| {
                const index: u16 = @intCast(k);
                try testing.expectEqual(index, map.indexOf(entry.text));
                if (entry.is_char) continue;
                // it is found from its start, which is in the map
                const start = map.indexOf(entry.text[0..lastCharStart(entry.text)]).?;
                try testing.expectEqual(index, map.longer(start, decodeValid(entry.text[lastCharStart(entry.text)..])));
                try testing.expectEqual(0, map.longer(start, data.no_char));
            }
        }
    }
}
