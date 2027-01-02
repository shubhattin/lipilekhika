//! The types of the script data, as the engine uses it (see `decode.zig` for how it is read).

const std = @import("std");
const Script = @import("../scripts.zig").Script;
const char_table = @import("char_table.zig");
const CharIndexTable = char_table.CharIndexTable;
const UsualChars = @import("usual_chars.zig").UsualChars;

/// What an item is. A krama has a kind in the brahmic scripts only.
pub const ListKind = enum(u8) {
    none,
    anya,
    vyanjana,
    matra,
    svara,

    /// The kind of a krama in every brahmic script, `none` if there is none (`-1`)
    pub fn ofKrama(krama: i16) ListKind {
        return switch (krama) {
            // (a svara, then its mAtrA)
            1...44 => if (krama & 1 == 1) .svara else .matra,
            52...100 => .vyanjana,
            else => .none,
        };
    }
};

// The krama indexes with a meaning of their own, the same in every script (checked by the
// generator of the script data)
pub const krama_om = 0;
pub const krama_schwa = 1;
pub const krama_halant = 49;
pub const krama_nuqta = 50;
/// The number of kramas of every script
pub const krama_count = 117;

/// No character: what a `u21` character field has when there is none (not a code point, so no
/// character of a text is equal to it)
pub const no_char: u21 = std.math.maxInt(u21);

/// A text of a `Map` and what it is read as
pub const Entry = struct {
    text: []const u8,
    /// The kramas, `-1` in it: only the start of longer texts
    krama: []const i16,
    /// The characters that continue the text to a longer one, and the entry of that one
    longer: []const Longer = &.{},
    /// The kind of the text: the one of its kramas, if the data has no other one
    kind: ListKind,
    /// `krama` is of this text. Else it is the krama with the same text, or empty if there is none.
    has_krama: bool,
    /// The text is one character
    is_char: bool = false,
    /// In a typing map: the index in `customs` of the character only this script has
    custom: u8 = no_custom,

    pub const no_custom = std.math.maxInt(u8);

    /// The text is read as some krama, it is not only the start of longer texts (`c` of `ch`)
    pub fn hasOutput(entry: *const Entry) bool {
        return entry.krama.len > 1 or (entry.krama.len == 1 and entry.krama[0] != -1);
    }

    /// Like `hasOutput`, and no part of it is only the start of a longer text
    pub fn isFullyRead(entry: *const Entry) bool {
        return entry.has_krama and entry.krama.len != 0 and
            std.mem.findScalar(i16, entry.krama, -1) == null;
    }

    /// The krama of a text which has one of its own, `null` if it has several or none
    pub fn singleKrama(entry: *const Entry) ?i16 {
        return if (entry.has_krama and entry.krama.len == 1) entry.krama[0] else null;
    }

    pub fn hasLonger(entry: *const Entry) bool {
        return entry.longer.len != 0;
    }
};

pub const Longer = packed struct(u32) { c: u21, entry: u11 };

/// Texts and the krama they are read as: the texts of a script which are not a krama text of one
/// character, or the keys of a typing map. The longest text is found from the first character on
/// by following `longer`.
pub const Map = struct {
    /// In the order of their texts
    entries: []Entry,
    /// What a character starts: an entry, a krama text of one character (`direct_krama_flag`), or
    /// it is copied
    chars: CharIndexTable,

    pub fn indexOf(map: *const Map, text: []const u8) ?u16 {
        const index, const is_found = search(map.entries, text);
        return if (is_found) @intCast(index) else null;
    }

    /// Where `text` is in the sorted `entries` (or goes), and whether it is there
    pub fn search(entries: []const Entry, text: []const u8) struct { usize, bool } {
        var low: usize = 0;
        var high = entries.len;
        while (low < high) {
            const middle = (low + high) / 2;
            switch (std.mem.order(u8, entries[middle].text, text)) {
                .lt => low = middle + 1,
                .gt => high = middle,
                .eq => return .{ middle, true },
            }
        }
        return .{ low, false };
    }

    /// The entry that `c` continues the entry `index` to, `0` if there is none (no text continues to
    /// the first one)
    pub inline fn longer(map: *const Map, index: u16, c: u21) u16 {
        for (map.entries[index].longer) |longer_one| if (longer_one.c == c) return longer_one.entry;
        return 0;
    }
};

/// A character that only one script has, or that is typed with a key of its own
pub const CustomChar = struct {
    text: []const u8,
    kind: ListKind,
    /// The index of its key in the map
    key: ?u16,
};

/// The keys of typing. Shared by the scripts with the same ones.
pub const TypingMap = struct {
    map: Map,
    customs: []const CustomChar,
};

/// The data of a script, with the tables used to look things up in it
pub const ScriptData = struct {
    script: Script,
    is_brahmic: bool,
    /// The inherent vowel is not read at the end of a word (brahmic)
    schwa_property: bool,
    /// Empty if it is not a brahmic script (or has no nuqta)
    halant: []const u8,
    nuqta: []const u8,
    /// The same as characters (`no_char` if they are empty)
    halant_char: u21,
    nuqta_char: u21,
    map: Map,
    /// Index in `map` of a sign written as a consonant + halant (the Tamil anusvAra ம்), `0` if
    /// there is none. Where the sign cannot be it is that consonant + halant.
    dead_consonant_sign: u16,
    /// The text of each krama. The same index is the same letter in every script.
    krama_texts: [krama_count][]const u8,
    /// The first krama with a text of one character
    krama_chars: CharIndexTable,
    /// Its typing map (`null` for `Normal`)
    typing_map: ?u8,
    /// The action table of the usual characters when reading this script (not for typing)
    usual_chars: UsualChars,

    /// The text of a krama, empty if there is none (`-1`)
    pub fn kramaText(data: *const ScriptData, krama: i16) []const u8 {
        return if (krama < 0) "" else data.krama_texts[@intCast(krama)];
    }

    /// The kind of a krama, `none` if there is none (`-1`) or this is not a brahmic script
    pub fn kramaKind(data: *const ScriptData, krama: i16) ListKind {
        return if (data.is_brahmic) .ofKrama(krama) else .none;
    }

    /// The first krama with the text `c`, `-1` if none
    pub inline fn kramaOfChar(data: *const ScriptData, c: u21) i16 {
        // (`empty` is -1 as well)
        return @bitCast(data.krama_chars.get(c));
    }
};

/// A rule of a custom option, on kramas
pub const Rule = union(enum) {
    /// Checked in the input: `prev` that comes before any one of `following`
    replace_prev_krama_keys: struct {
        prev: []const i16,
        following: []const i16,
        replace_with: []const i16,
    },
    /// Checked in the output, after every krama that is written: any one of `to_replace`.
    /// `replace_text` (if it is not empty) is written instead of `replace_with`.
    direct_replace: struct {
        to_replace: []const i16,
        replace_with: []const i16,
        replace_text: []const u8,
    },
};

/// A custom option: the scripts it applies to (a bit per script, in `Script` order) and its rules
pub const CustomOptionInfo = struct {
    from: u32,
    to: u32,
    rules: []const Rule,

    pub fn isFor(option: *const CustomOptionInfo, from: Script, to: Script) bool {
        return option.from & scriptBit(from) != 0 and option.to & scriptBit(to) != 0;
    }

    pub fn scriptBit(script: Script) u32 {
        return @as(u32, 1) << @intCast(@backingInt(script));
    }
};
