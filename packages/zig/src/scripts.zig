//! Script, language and alias names, and their resolution to a `Script`.

const std = @import("std");
const generated = @import("generated/scripts.zig");

pub const Script = generated.Script;
pub const script_names = generated.script_names;
pub const script_ids = generated.script_ids;
pub const langs = generated.langs;
pub const lang_script_map = generated.lang_script_map;
pub const script_alternates_map = generated.script_alternates_map;

pub const NameId = struct { name: []const u8, id: u8 };
pub const NameScript = struct { name: []const u8, script: Script };

/// The number of scripts.
pub const count = script_names.len;

/// The longest name, language or alias (bigger inputs are not looked up).
const max_name_len = blk: {
    var max: usize = 0;
    for (script_names) |n| max = @max(max, n.len);
    for (lang_script_map) |e| max = @max(max, e.name.len);
    for (script_alternates_map) |e| max = @max(max, e.name.len);
    break :blk max;
};

fn lowerComptime(comptime s: []const u8) []const u8 {
    comptime {
        var out: [s.len]u8 = undefined;
        for (s, &out) |c, *o| o.* = std.ascii.toLower(c);
        const final = out;
        return &final;
    }
}

/// Lowercase name of every script, language and alias -> its script.
const name_map = blk: {
    @setEvalBranchQuota(20_000);
    const n = script_names.len + lang_script_map.len + script_alternates_map.len;
    var kvs: [n]struct { []const u8, Script } = undefined;
    var i: usize = 0;
    for (script_names, 0..) |name_, tag| {
        kvs[i] = .{ lowerComptime(name_), @fromBackingInt(@intCast(tag)) };
        i += 1;
    }
    for (lang_script_map) |e| {
        kvs[i] = .{ lowerComptime(e.name), e.script };
        i += 1;
    }
    for (script_alternates_map) |e| {
        kvs[i] = .{ lowerComptime(e.name), e.script };
        i += 1;
    }
    break :blk std.StaticStringMap(Script).initComptime(kvs);
};

/// Resolves a script name, a language name (`Hindi`) or an alias (`dev`, `hk`), ignoring ASCII
/// case. Returns `null` for an unknown name.
pub fn fromName(text: []const u8) ?Script {
    if (text.len > max_name_len) return null;
    var buf: [max_name_len]u8 = undefined;
    return name_map.get(std.ascii.lowerString(&buf, text));
}

/// The script with the `script_list.json` id `script_id`.
pub fn fromId(script_id: u8) ?Script {
    for (script_ids, 0..) |sid, tag| {
        if (sid == script_id) return @fromBackingInt(@intCast(tag));
    }
    return null;
}

/// The name of the script (`Tamil-Extended`).
pub fn name(script: Script) []const u8 {
    return script_names[@backingInt(script)];
}

/// The `script_list.json` id of the script.
pub fn id(script: Script) u8 {
    return script_ids[@backingInt(script)];
}

const testing = std.testing;

test "every script resolves from its name and id" {
    for (script_names, 0..) |n, tag| {
        const script: Script = @fromBackingInt(@intCast(tag));
        try testing.expectEqual(script, Script.fromName(n).?);
        try testing.expectEqual(script, Script.fromId(script.id()).?);
        try testing.expectEqualStrings(n, script.name());
    }
    try testing.expectEqual(null, Script.fromId(19));
    try testing.expectEqual(null, Script.fromName("Klingon"));
    try testing.expectEqual(null, Script.fromName(""));
    try testing.expectEqual(null, Script.fromName("a-name-much-longer-than-any-script-name"));
}

test "script acronyms" {
    const cases = [_]struct { []const u8, Script }{
        .{ "dev", .devanagari },              .{ "te", .telugu },              .{ "tel", .telugu },
        .{ "tam", .tamil },                   .{ "tam-ext", .tamil_extended }, .{ "ben", .bengali },
        .{ "be", .bengali },                  .{ "ka", .kannada },             .{ "kan", .kannada },
        .{ "gu", .gujarati },                 .{ "guj", .gujarati },           .{ "mal", .malayalam },
        .{ "or", .odia },                     .{ "od", .odia },                .{ "oriya", .odia },
        .{ "si", .sinhala },                  .{ "sinh", .sinhala },           .{ "sin", .sinhala },
        .{ "en", .normal },                   .{ "rom", .romanized },          .{ "slp1", .slp1 },
        .{ "SLP1", .slp1 },                   .{ "hk", .harvard_kyoto },       .{ "itrans", .itrans },
        .{ "ITRANS", .itrans },               .{ "iast", .iast },              .{ "IAST", .iast },
        .{ "harvard-kyoto", .harvard_kyoto }, .{ "gur", .gurumukhi },          .{ "as", .assamese },
        // case insensitive
        .{ "DEV", .devanagari },              .{ "Te", .telugu },              .{ "TEL", .telugu },
        .{ "TAM-EXT", .tamil_extended },
        // languages
             .{ "sa", .devanagari },          .{ "san", .devanagari },
        .{ "hin", .devanagari },              .{ "hi", .devanagari },          .{ "mar", .devanagari },
        .{ "ne", .devanagari },               .{ "nep", .devanagari },         .{ "pun", .gurumukhi },
        .{ "Hindi", .devanagari },            .{ "Sanskrit", .devanagari },    .{ "English", .normal },
        .{ "Punjabi", .gurumukhi },
    };
    for (cases) |c| {
        testing.expectEqual(c[1], Script.fromName(c[0]).?) catch |err| {
            std.debug.print("name: {s}\n", .{c[0]});
            return err;
        };
    }
}
