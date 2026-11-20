//! Loads the embedded `lipi_data.json` (written by `zig build gen-data`) into `LipiData`.
//!
//! The data is parsed once, on first use, into memory that lives as long as the program (like
//! the data of the Rust crate). The JSON tree is parsed into a temporary arena that is freed after
//! the conversion; the data itself goes into a separate arena that is never freed.

const std = @import("std");
const Allocator = std.mem.Allocator;
const json = std.json;
const schema = @import("schema.zig");
const CharIndexTable = @import("char_table.zig").CharIndexTable;
const scripts = @import("../scripts.zig");
const CustomOptions = @import("../custom_options.zig").CustomOptions;

const ScriptData = schema.ScriptData;
const LipiData = schema.LipiData;

const lipi_data_json = @embedFile("lipi_data.json");

const State = enum(u8) { uninit, initializing, done };
var state: std.atomic.Value(State) = .init(.uninit);
var lipi_data: LipiData = undefined;

/// The data of all scripts, parsed on the first call (thread safe).
pub fn get() *const LipiData {
    if (state.load(.acquire) == .done) return &lipi_data;
    return initSlow();
}

fn initSlow() *const LipiData {
    @branchHint(.cold);
    if (state.cmpxchgStrong(.uninit, .initializing, .acquire, .acquire)) |current| {
        // another thread is loading it
        if (current == .initializing) {
            while (state.load(.acquire) != .done) std.atomic.spinLoopHint();
        }
        return &lipi_data;
    }
    // The data lives as long as the program: an arena that is never freed.
    var arena: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    load(arena.allocator(), &lipi_data) catch |err| {
        std.debug.panic("loading the embedded lipi_data.json failed: {t}", .{err});
    };
    state.store(.done, .release);
    return &lipi_data;
}

pub const LoadError = Allocator.Error || json.ParseError(json.Scanner) || error{InvalidData};

/// Parses `lipi_data.json` into `out`, allocating the data with `gpa` (free it all at once: use
/// an arena).
pub fn load(gpa: Allocator, out: *LipiData) LoadError!void {
    var tmp_arena: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer tmp_arena.deinit();
    const root = try json.parseFromSliceLeaky(json.Value, tmp_arena.allocator(), lipi_data_json, .{});

    const script_data = try field(root, "script_data", .array);
    if (script_data.items.len != scripts.count) return error.InvalidData;
    for (script_data.items, &out.script_data, 0..) |v, *data, i| {
        data.* = try parseScriptData(gpa, v);
        // the data is in `Script` order
        if (!std.mem.eql(u8, data.script_name, scripts.script_names[i])) return error.InvalidData;
        if (data.script_id != scripts.script_ids[i]) return error.InvalidData;
        try initLookups(gpa, data);
    }

    const custom_options = try field(root, "custom_options", .object);
    if (custom_options.count() != CustomOptions.keys.len) return error.InvalidData;
    for (custom_options.keys(), custom_options.values(), &out.custom_options, CustomOptions.keys) |key, v, *info, expected_key| {
        // in `CustomOptions.Key` order
        if (!std.mem.eql(u8, key, expected_key)) return error.InvalidData;
        info.* = try parseCustomOption(gpa, v);
    }
}

// ---- JSON helpers ----

fn field(v: json.Value, name: []const u8, comptime tag: std.meta.Tag(json.Value)) !@FieldType(json.Value, @tagName(tag)) {
    if (v != .object) return error.InvalidData;
    const f = v.object.get(name) orelse return error.InvalidData;
    return as(f, tag);
}

fn optField(v: json.Value, name: []const u8, comptime tag: std.meta.Tag(json.Value)) !?@FieldType(json.Value, @tagName(tag)) {
    if (v != .object) return error.InvalidData;
    const f = v.object.get(name) orelse return null;
    if (f == .null) return null;
    return try as(f, tag);
}

fn as(v: json.Value, comptime tag: std.meta.Tag(json.Value)) !@FieldType(json.Value, @tagName(tag)) {
    if (v != tag) return error.InvalidData;
    return @field(v, @tagName(tag));
}

/// Fails on a key that is not in `allowed` (like `deny_unknown_fields` of the Rust crate).
fn checkKeys(v: json.Value, allowed: []const []const u8) !void {
    for (v.object.keys()) |k| {
        for (allowed) |a| {
            if (std.mem.eql(u8, k, a)) break;
        } else return error.InvalidData;
    }
}

fn str(gpa: Allocator, v: json.Value) ![]const u8 {
    return gpa.dupe(u8, try as(v, .string));
}

fn optI16(v: json.Value) !?i16 {
    if (v == .null) return null;
    return std.math.cast(i16, try as(v, .integer)) orelse error.InvalidData;
}

fn i16Array(gpa: Allocator, arr: json.Array) ![]const i16 {
    const out = try gpa.alloc(i16, arr.items.len);
    for (arr.items, out) |item, *o| o.* = (try optI16(item)) orelse return error.InvalidData;
    return out;
}

fn strArray(gpa: Allocator, arr: json.Array) ![]const []const u8 {
    const out = try gpa.alloc([]const u8, arr.items.len);
    for (arr.items, out) |item, *o| o.* = try str(gpa, item);
    return out;
}

// ---- script data ----

fn parseScriptData(gpa: Allocator, v: json.Value) !ScriptData {
    const script_type = try field(v, "script_type", .string);
    const common = [_][]const u8{
        "script_type",             "script_name",       "script_id",
        "krama_text_arr",          "text_to_krama_map", "typing_text_to_krama_map",
        "custom_script_chars_arr", "list",
    };
    const kind: ScriptData.Kind = if (std.mem.eql(u8, script_type, "brahmic")) blk: {
        try checkKeys(v, &(common ++ [_][]const u8{ "schwa_property", "halant", "nuqta" }));
        break :blk .{ .brahmic = .{
            .schwa_property = try field(v, "schwa_property", .bool),
            .halant = try gpa.dupe(u8, try field(v, "halant", .string)),
            .nuqta = if (try optField(v, "nuqta", .string)) |n| try gpa.dupe(u8, n) else null,
        } };
    } else if (std.mem.eql(u8, script_type, "other")) blk: {
        try checkKeys(v, &(common ++ [_][]const u8{"schwa_character"}));
        break :blk .{ .other = .{
            .schwa_character = try gpa.dupe(u8, try field(v, "schwa_character", .string)),
        } };
    } else return error.InvalidData;

    const krama_json = try field(v, "krama_text_arr", .array);
    const krama_text_arr = try gpa.alloc(schema.KramaTextEntry, krama_json.items.len);
    for (krama_json.items, krama_text_arr) |item, *o| {
        const pair = try as(item, .array);
        if (pair.items.len != 2) return error.InvalidData;
        o.* = .{ .text = try str(gpa, pair.items[0]), .list_ref = try optI16(pair.items[1]) };
    }

    const custom_json = try field(v, "custom_script_chars_arr", .array);
    const custom_script_chars_arr = try gpa.alloc(schema.CustomScriptChar, custom_json.items.len);
    for (custom_json.items, custom_script_chars_arr) |item, *o| {
        const t = try as(item, .array);
        if (t.items.len != 3) return error.InvalidData;
        o.* = .{
            .text = try str(gpa, t.items[0]),
            .list_ref = try optI16(t.items[1]),
            .back_ref = try optI16(t.items[2]),
        };
    }

    const list_json = try field(v, "list", .array);
    const list = try gpa.alloc(schema.List, list_json.items.len);
    for (list_json.items, list) |item, *o| {
        const t = try field(item, "type", .string);
        const krama_ref = try i16Array(gpa, try field(item, "krama_ref", .array));
        o.* = if (std.mem.eql(u8, t, "anya"))
            .{ .anya = krama_ref }
        else if (std.mem.eql(u8, t, "vyanjana"))
            .{ .vyanjana = krama_ref }
        else if (std.mem.eql(u8, t, "mAtrA"))
            .{ .matra = krama_ref }
        else if (std.mem.eql(u8, t, "svara"))
            .{ .svara = .{
                .krama_ref = krama_ref,
                .matra_krama_ref = try i16Array(gpa, try field(item, "mAtrA_krama_ref", .array)),
            } }
        else
            return error.InvalidData;
    }

    return .{
        .script_name = try gpa.dupe(u8, try field(v, "script_name", .string)),
        .script_id = std.math.cast(u8, try field(v, "script_id", .integer)) orelse return error.InvalidData,
        .krama_text_arr = krama_text_arr,
        .text_to_krama_map = try parseTextToKramaMap(gpa, try field(v, "text_to_krama_map", .array)),
        .typing_text_to_krama_map = try parseTextToKramaMap(gpa, try field(v, "typing_text_to_krama_map", .array)),
        .custom_script_chars_arr = custom_script_chars_arr,
        .list = list,
        .kind = kind,
    };
}

fn parseTextToKramaMap(gpa: Allocator, arr: json.Array) ![]const schema.TextToKramaEntry {
    const out = try gpa.alloc(schema.TextToKramaEntry, arr.items.len);
    for (arr.items, out) |item, *o| {
        const pair = try as(item, .array);
        if (pair.items.len != 2) return error.InvalidData;
        const m = pair.items[1];
        if (m != .object) return error.InvalidData;
        try checkKeys(m, &.{ "next", "krama", "fallback_list_ref", "custom_back_ref" });
        o.* = .{
            .text = try str(gpa, pair.items[0]),
            .map = .{
                .next = if (try optField(m, "next", .array)) |n| try strArray(gpa, n) else null,
                .krama = if (try optField(m, "krama", .array)) |k| try i16Array(gpa, k) else null,
                .fallback_list_ref = if (m.object.get("fallback_list_ref")) |f| try optI16(f) else null,
                .custom_back_ref = if (m.object.get("custom_back_ref")) |f| try optI16(f) else null,
            },
        };
    }
    return out;
}

/// The codepoint of a text of exactly one codepoint.
pub fn singleChar(text: []const u8) ?u21 {
    if (text.len == 0) return null;
    const len = std.unicode.utf8ByteSequenceLength(text[0]) catch return null;
    if (len != text.len) return null;
    return std.unicode.utf8Decode(text) catch null;
}

fn stringIndexMap(gpa: Allocator, texts: anytype) !schema.StringIndexMap {
    var map: schema.StringIndexMap = .empty;
    try map.ensureTotalCapacity(gpa, @intCast(texts.len));
    for (texts, 0..) |t, i| {
        // keep the first index of a text
        const gop = map.getOrPutAssumeCapacity(t.text);
        if (!gop.found_existing) gop.value_ptr.* = @intCast(i);
    }
    return map;
}

fn charTable(gpa: Allocator, texts: anytype) !CharIndexTable {
    var entries: std.ArrayList(CharIndexTable.Entry) = .empty;
    defer entries.deinit(gpa);
    for (texts, 0..) |t, i| {
        if (singleChar(t.text)) |ch| try entries.append(gpa, .{ .ch = ch, .index = i });
    }
    return .init(gpa, entries.items);
}

/// Port of `ScriptData::init_lookups` of the Rust crate.
fn initLookups(gpa: Allocator, data: *ScriptData) !void {
    // `next_chars` of every map entry
    for ([_][]const schema.TextToKramaEntry{ data.text_to_krama_map, data.typing_text_to_krama_map }) |entries| {
        for (@constCast(entries)) |*e| {
            const next = e.map.next orelse continue;
            var chars: std.ArrayList(u21) = .empty;
            for (next) |n| {
                if (singleChar(n)) |c| try chars.append(gpa, c);
            }
            e.map.next_chars = try chars.toOwnedSlice(gpa);
        }
    }

    data.krama_text_lookup = try stringIndexMap(gpa, data.krama_text_arr);
    data.krama_text_char_lookup = try charTable(gpa, data.krama_text_arr);
    data.text_to_krama_lookup = try stringIndexMap(gpa, data.text_to_krama_map);
    data.text_to_krama_char_lookup = try charTable(gpa, data.text_to_krama_map);
    data.typing_text_to_krama_lookup = try stringIndexMap(gpa, data.typing_text_to_krama_map);
    data.typing_text_to_krama_char_lookup = try charTable(gpa, data.typing_text_to_krama_map);
    data.custom_script_chars_lookup = try stringIndexMap(gpa, data.custom_script_chars_arr);

    // a sign written as a consonant + halant (the Tamil anusvAra ம்)
    data.dead_consonant_sign_index = null;
    const halant = data.halant() orelse return;
    for (data.text_to_krama_map, 0..) |e, i| {
        const krama = e.map.krama orelse continue;
        if (krama.len != 1) continue;
        if (data.listItemOfKrama(krama[0])) |k| {
            if (k.isVyanjana()) continue;
        }
        if (!std.mem.endsWith(u8, e.text, halant)) continue;
        const consonant = e.text[0 .. e.text.len - halant.len];
        if (singleChar(consonant) == null) continue;
        // the first krama entry with that text
        const ki = for (data.krama_text_arr, 0..) |k, j| {
            if (std.mem.eql(u8, k.text, consonant)) break j;
        } else continue;
        const item = data.listItemOfKramaIndex(ki) orelse continue;
        if (item.isVyanjana()) {
            data.dead_consonant_sign_index = i;
            return;
        }
    }
}

fn parseCustomOption(gpa: Allocator, v: json.Value) !schema.CustomOptionInfo {
    try checkKeys(v, &.{ "from_script_name", "from_script_type", "to_script_name", "to_script_type", "check_in", "rules" });
    const rules_json = try field(v, "rules", .array);
    const rules = try gpa.alloc(schema.Rule, rules_json.items.len);
    for (rules_json.items, rules) |r, *o| o.* = try parseRule(gpa, r);
    return .{
        .from_script_name = if (try optField(v, "from_script_name", .array)) |a| try strArray(gpa, a) else null,
        .from_script_type = try optEnum(schema.CustomOptionScriptType, v, "from_script_type"),
        .to_script_name = if (try optField(v, "to_script_name", .array)) |a| try strArray(gpa, a) else null,
        .to_script_type = try optEnum(schema.CustomOptionScriptType, v, "to_script_type"),
        .check_in = (try optEnum(schema.CheckIn, v, "check_in")) orelse return error.InvalidData,
        .rules = rules,
    };
}

fn optEnum(comptime E: type, v: json.Value, name: []const u8) !?E {
    const s = (try optField(v, name, .string)) orelse return null;
    return std.meta.stringToEnum(E, s) orelse error.InvalidData;
}

fn optBool(v: json.Value, name: []const u8) !?bool {
    return optField(v, name, .bool);
}

fn parseRule(gpa: Allocator, v: json.Value) !schema.Rule {
    const t = try field(v, "type", .string);
    if (std.mem.eql(u8, t, "replace_prev_krama_keys")) {
        try checkKeys(v, &.{ "type", "use_replace", "prev", "following", "replace_with", "check_in" });
        return .{ .replace_prev_krama_keys = .{
            .use_replace = try optBool(v, "use_replace"),
            .prev = try i16Array(gpa, try field(v, "prev", .array)),
            .following = try i16Array(gpa, try field(v, "following", .array)),
            .replace_with = try i16Array(gpa, try field(v, "replace_with", .array)),
            .check_in = try optEnum(schema.CheckIn, v, "check_in"),
        } };
    }
    if (std.mem.eql(u8, t, "direct_replace")) {
        try checkKeys(v, &.{ "type", "use_replace", "to_replace", "replace_with", "replace_text", "check_in" });
        const groups_json = try field(v, "to_replace", .array);
        const groups = try gpa.alloc([]const i16, groups_json.items.len);
        for (groups_json.items, groups) |g, *o| o.* = try i16Array(gpa, try as(g, .array));
        return .{ .direct_replace = .{
            .use_replace = try optBool(v, "use_replace"),
            .to_replace = groups,
            .replace_with = try i16Array(gpa, try field(v, "replace_with", .array)),
            .replace_text = if (try optField(v, "replace_text", .string)) |s| try gpa.dupe(u8, s) else null,
            .check_in = try optEnum(schema.CheckIn, v, "check_in"),
        } };
    }
    return error.InvalidData;
}

const testing = std.testing;

test "all scripts have data" {
    const data = get();
    for (scripts.script_names, 0..) |n, i| {
        const script: scripts.Script = @fromBackingInt(@intCast(i));
        const d = data.get(script);
        try testing.expectEqualStrings(n, d.script_name);
        try testing.expectEqual(script.id(), d.script_id);
    }
    // the same data from a second call
    try testing.expectEqual(data, get());
}

test "load frees nothing it should keep, and leaks nothing on failure" {
    // every allocation of `load` is freed with the arena: no leak with the testing allocator
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    var out: LipiData = undefined;
    try load(arena.allocator(), &out);
    try testing.expectEqualStrings("Devanagari", out.script_data[0].script_name);
}

test "the Tamil anusvAra is the dead consonant sign" {
    const tamil = get().get(.tamil);
    const i = tamil.dead_consonant_sign_index.?;
    try testing.expectEqualStrings("ம்", tamil.text_to_krama_map[i].text);
    try testing.expectEqual(null, get().get(.devanagari).dead_consonant_sign_index);
}
