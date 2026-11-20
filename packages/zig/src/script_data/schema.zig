//! The runtime form of the script data and the custom option rules.
//!
//! Every field is a slice, so the same types hold the data parsed from JSON at runtime
//! (`loader.zig`) and, later, data generated as constants.

const std = @import("std");
const CharIndexTable = @import("char_table.zig").CharIndexTable;
const Script = @import("../scripts.zig").Script;
const CustomOptions = @import("../custom_options.zig").CustomOptions;

/// An entry of `text_to_krama_map` and `typing_text_to_krama_map`.
pub const TextToKramaMap = struct {
    next: ?[]const []const u8 = null,
    krama: ?[]const i16 = null,
    fallback_list_ref: ?i16 = null,
    /// only in `typing_text_to_krama_map`
    custom_back_ref: ?i16 = null,
    /// The single-codepoint entries of `next`, for allocation-free membership checks.
    next_chars: []const u21 = &.{},

    pub inline fn nextCharsContain(map: *const TextToKramaMap, ch: u21) bool {
        return std.mem.indexOfScalar(u21, map.next_chars, ch) != null;
    }
};

pub const TextToKramaEntry = struct {
    text: []const u8,
    map: TextToKramaMap,
};

pub const KramaTextEntry = struct {
    text: []const u8,
    list_ref: ?i16,
};

pub const CustomScriptChar = struct {
    text: []const u8,
    list_ref: ?i16,
    back_ref: ?i16,
};

/// The type of a krama entry.
pub const List = union(Kind) {
    anya: []const i16,
    vyanjana: []const i16,
    matra: []const i16,
    svara: struct { krama_ref: []const i16, matra_krama_ref: []const i16 },

    pub const Kind = enum(u8) { anya, vyanjana, matra, svara };

    pub inline fn kind(list: *const List) Kind {
        return std.meta.activeTag(list.*);
    }
    pub inline fn isSvara(list: *const List) bool {
        return list.kind() == .svara;
    }
    pub inline fn isMatra(list: *const List) bool {
        return list.kind() == .matra;
    }
    pub inline fn isVyanjana(list: *const List) bool {
        return list.kind() == .vyanjana;
    }
    pub inline fn isAnya(list: *const List) bool {
        return list.kind() == .anya;
    }

    /// Stand-in for list items synthesized at runtime: the context only reads the kind.
    pub const anya_item: List = .{ .anya = &.{} };
};

inline fn widen(v: ?u32) ?usize {
    return if (v) |x| x else null;
}

/// String -> first index with it.
pub const StringIndexMap = std.HashMapUnmanaged([]const u8, u32, StringContext, std.hash_map.default_max_load_percentage);

/// `std.hash_map.StringContext` (Wyhash) with an inlined compare for the short keys.
pub const StringContext = struct {
    pub fn hash(_: StringContext, s: []const u8) u64 {
        return std.hash.Wyhash.hash(0, s);
    }
    pub fn eql(_: StringContext, a: []const u8, b: []const u8) bool {
        return eqlStr(a, b);
    }
};

/// `std.mem.eql(u8, a, b)`, inlined, for the short texts of the script data (a few
/// codepoints): the same slice is equal at once, up to 16 bytes are compared with two
/// overlapping loads.
pub inline fn eqlStr(a: []const u8, b: []const u8) bool {
    if (a.len != b.len) return false;
    const len = a.len;
    if (a.ptr == b.ptr or len == 0) return true;
    if (len >= 8 and len <= 16) {
        const x = std.mem.readInt(u64, a[0..8], .little) ^ std.mem.readInt(u64, b[0..8], .little);
        const y = std.mem.readInt(u64, a[len - 8 ..][0..8], .little) ^ std.mem.readInt(u64, b[len - 8 ..][0..8], .little);
        return x | y == 0;
    }
    if (len >= 4 and len < 8) {
        const x = std.mem.readInt(u32, a[0..4], .little) ^ std.mem.readInt(u32, b[0..4], .little);
        const y = std.mem.readInt(u32, a[len - 4 ..][0..4], .little) ^ std.mem.readInt(u32, b[len - 4 ..][0..4], .little);
        return x | y == 0;
    }
    if (len < 4) return (a[0] ^ b[0]) | (a[len / 2] ^ b[len / 2]) | (a[len - 1] ^ b[len - 1]) == 0;
    return std.mem.eql(u8, a, b);
}

test "eqlStr is std.mem.eql" {
    const words = [_][]const u8{ "", "a", "b", "ab", "ba", "abc", "abd", "क", "ख", "क्ष", "क्श", "abcdefgh", "abcdefgi", "bbcdefgh", "abcdefghijklmnop", "abcdefghijklmnoq", "abcdefghijklmnopq", "abcdefghijklmnopr" };
    for (words) |x| for (words) |y| {
        try std.testing.expectEqual(std.mem.eql(u8, x, y), eqlStr(x, y));
    };
}

pub const ScriptData = struct {
    script_name: []const u8,
    script_id: u8,
    krama_text_arr: []const KramaTextEntry,
    text_to_krama_map: []const TextToKramaEntry,
    typing_text_to_krama_map: []const TextToKramaEntry,
    custom_script_chars_arr: []const CustomScriptChar,
    list: []const List,
    kind: Kind,

    // ---- lookups ----
    krama_text_lookup: StringIndexMap = .empty,
    krama_text_char_lookup: CharIndexTable = .{},
    text_to_krama_lookup: StringIndexMap = .empty,
    text_to_krama_char_lookup: CharIndexTable = .{},
    typing_text_to_krama_lookup: StringIndexMap = .empty,
    typing_text_to_krama_char_lookup: CharIndexTable = .{},
    custom_script_chars_lookup: StringIndexMap = .empty,
    /// Index in `text_to_krama_map` of a sign written as a consonant + halant (the Tamil
    /// anusvAra ம்). Where the sign cannot be it is that consonant + halant.
    dead_consonant_sign_index: ?usize = null,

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

    /// The halant of a brahmic script.
    pub inline fn halant(data: *const ScriptData) ?[]const u8 {
        return switch (data.kind) {
            .brahmic => |b| b.halant,
            .other => null,
        };
    }

    pub fn kramaTextOrNull(data: *const ScriptData, idx: i16) ?[]const u8 {
        if (idx < 0) return null;
        const i: usize = @intCast(idx);
        if (i >= data.krama_text_arr.len) return null;
        return data.krama_text_arr[i].text;
    }

    pub inline fn kramaTextOrEmpty(data: *const ScriptData, idx: i16) []const u8 {
        return data.kramaTextOrNull(idx) orelse "";
    }

    pub inline fn kramaIndexOfText(data: *const ScriptData, text: []const u8) ?usize {
        return widen(data.krama_text_lookup.get(text));
    }

    pub inline fn kramaIndexOfChar(data: *const ScriptData, ch: u21) ?usize {
        return data.krama_text_char_lookup.get(ch);
    }

    pub inline fn textToKramaMapIndex(data: *const ScriptData, text: []const u8, use_typing_map: bool) ?usize {
        return if (use_typing_map)
            widen(data.typing_text_to_krama_lookup.get(text))
        else
            widen(data.text_to_krama_lookup.get(text));
    }

    pub inline fn textToKramaMapCharIndex(data: *const ScriptData, ch: u21, use_typing_map: bool) ?usize {
        return if (use_typing_map)
            data.typing_text_to_krama_char_lookup.get(ch)
        else
            data.text_to_krama_char_lookup.get(ch);
    }

    pub inline fn customScriptCharIndexOfText(data: *const ScriptData, text: []const u8) ?usize {
        return widen(data.custom_script_chars_lookup.get(text));
    }

    /// The list item (type info) of the `krama_text_arr` entry `krama_index`.
    pub inline fn listItemOfKramaIndex(data: *const ScriptData, krama_index: usize) ?*const List {
        if (krama_index >= data.krama_text_arr.len) return null;
        const list_ref = data.krama_text_arr[krama_index].list_ref orelse return null;
        return data.listAt(list_ref);
    }

    /// `listItemOfKramaIndex` for a krama index as it is stored (negative: none).
    pub inline fn listItemOfKrama(data: *const ScriptData, krama_index: i16) ?*const List {
        if (krama_index < 0) return null;
        return data.listItemOfKramaIndex(@intCast(krama_index));
    }

    /// The `list` entry `index` (negative or out of range: none).
    pub inline fn listAt(data: *const ScriptData, index: i16) ?*const List {
        if (index < 0) return null;
        const i: usize = @intCast(index);
        if (i >= data.list.len) return null;
        return &data.list[i];
    }

    /// Whether the codepoint is a mAtrA (vowel sign) of the script.
    pub fn isMatraChar(data: *const ScriptData, c: u21) bool {
        const i = data.kramaIndexOfChar(c) orelse return false;
        const item = data.listItemOfKramaIndex(i) orelse return false;
        return item.isMatra();
    }
};

pub const CustomOptionScriptType = enum { brahmic, other, all };

pub const CheckIn = enum { input, output };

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
        to_replace: []const []const i16,
        replace_with: []const i16,
        replace_text: ?[]const u8,
        check_in: ?CheckIn,
    },

    pub fn useReplace(rule: *const Rule) ?bool {
        return switch (rule.*) {
            inline else => |r| r.use_replace,
        };
    }

    pub fn checkIn(rule: *const Rule) ?CheckIn {
        return switch (rule.*) {
            inline else => |r| r.check_in,
        };
    }
};

/// The rules of one custom option, and the scripts it applies to.
pub const CustomOptionInfo = struct {
    from_script_name: ?[]const []const u8,
    from_script_type: ?CustomOptionScriptType,
    to_script_name: ?[]const []const u8,
    to_script_type: ?CustomOptionScriptType,
    check_in: CheckIn,
    rules: []const Rule,
};

/// The data of all scripts and the custom option rules.
pub const LipiData = struct {
    /// One entry per script, in `Script` order.
    script_data: [@import("../scripts.zig").count]ScriptData,
    /// One entry per option, in `CustomOptions.Key` order.
    custom_options: [CustomOptions.keys.len]CustomOptionInfo,

    pub inline fn get(data: *const LipiData, script: Script) *const ScriptData {
        return &data.script_data[@backingInt(script)];
    }
};
