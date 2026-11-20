//! The custom transliteration options (`CustomOptions`, generated from `custom_options.json`).

const std = @import("std");
const generated = @import("generated/custom_options.zig");

pub const CustomOptions = generated.CustomOptions;
pub const Key = CustomOptions.Key;

pub const Error = error{UnknownCustomOptionKey};

const key_map = blk: {
    var kvs: [CustomOptions.keys.len]struct { []const u8, Key } = undefined;
    for (CustomOptions.keys, 0..) |k, i| kvs[i] = .{ k, @fromBackingInt(@intCast(i)) };
    break :blk std.StaticStringMap(Key).initComptime(kvs);
};

/// The option of a `category:option` key (`all_to_normal:replace_avagraha_with_a`).
pub fn keyFromString(key: []const u8) ?Key {
    return key_map.get(key);
}

/// Whether the option with the `category:option` key is enabled.
pub fn getByKey(options: CustomOptions, key: []const u8) Error!bool {
    return options.get(keyFromString(key) orelse return error.UnknownCustomOptionKey);
}

/// Enables or disables the option with the `category:option` key.
pub fn setByKey(options: *CustomOptions, key: []const u8, value: bool) Error!void {
    options.set(keyFromString(key) orelse return error.UnknownCustomOptionKey, value);
}

const testing = std.testing;

test "keys round trip" {
    var options: CustomOptions = .{};
    for (CustomOptions.keys, 0..) |k, i| {
        const key: Key = @fromBackingInt(@intCast(i));
        try testing.expectEqual(key, Key.fromString(k).?);
        try testing.expectEqualStrings(k, key.string());
        try testing.expect(!try options.getByKey(k));
        try options.setByKey(k, true);
        try testing.expect(options.get(key));
        try testing.expect(CustomOptions.all_enabled.get(key));
    }
    try testing.expectEqual(CustomOptions.all_enabled, options);
    try testing.expectError(error.UnknownCustomOptionKey, options.setByKey("nope", true));
    try testing.expectError(error.UnknownCustomOptionKey, options.getByKey("nope"));
}
