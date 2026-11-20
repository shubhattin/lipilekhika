//! The test data (`test_data/`) for the tests and the benchmarks: the case types and the loader,
//! which reads the YAML files with `yaml.zig`. Not part of the library.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
pub const yaml = @import("yaml.zig");

/// `test_data/transliteration/**/*.yaml`
pub const TransliterationCase = struct {
    index: []const u8,
    from: []const u8,
    to: []const u8,
    input: []const u8,
    output: []const u8,
    options: ?yaml.Map(bool) = null,
    reversible: ?bool = null,
    todo: ?bool = null,
};

/// `test_data/typing/*.yaml`
pub const TypingCase = struct {
    index: []const u8,
    text: []const u8,
    output: []const u8,
    script: []const u8,
    preserve_check: bool = false,
    todo: bool = false,
    options: ?struct {
        useNativeNumerals: ?bool = null,
        includeInherentVowel: ?bool = null,
        autoContextTClearTimeMs: ?u64 = null,
    } = null,
};

/// `test_data/typing/context/*.yaml`
pub const ContextCase = struct {
    index: []const u8,
    text: []const u8,
    context: usize,
};

pub fn Suite(comptime Case: type) type {
    return struct {
        /// path of the file in its folder (`auto-nor-brahmic/auto-nor-brahmic-1.yaml`, `/` separated)
        file: []const u8,
        cases: []const Case,
    };
}

/// Reads every `.yaml` file under `dir_path` (sorted by path), not the ones in the folder
/// `skip_dir` (relative to it). Everything is allocated with `arena`.
pub fn loadSuites(comptime Case: type, io: Io, arena: Allocator, dir_path: []const u8, skip_dir: ?[]const u8) ![]const Suite(Case) {
    var dir = Io.Dir.cwd().openDir(io, dir_path, .{ .iterate = true }) catch |err| {
        std.debug.print("can not open {s} ({t}): run `bun run gen:test-data` from the repo root\n", .{ dir_path, err });
        return err;
    };
    defer dir.close(io);

    var paths: std.ArrayList([]const u8) = .empty;
    var walker = try dir.walk(arena);
    defer walker.deinit();
    while (try walker.next(io)) |entry| {
        if (entry.kind != .file or !std.mem.endsWith(u8, entry.basename, ".yaml")) continue;
        const path = try arena.dupe(u8, entry.path);
        std.mem.replaceScalar(u8, path, '\\', '/');
        if (skip_dir) |skip| {
            if (std.mem.startsWith(u8, path, skip) and path.len > skip.len and path[skip.len] == '/') continue;
        }
        try paths.append(arena, path);
    }
    std.mem.sort([]const u8, paths.items, {}, struct {
        fn lessThan(_: void, a: []const u8, b: []const u8) bool {
            return std.mem.lessThan(u8, a, b);
        }
    }.lessThan);
    if (paths.items.len == 0) {
        std.debug.print("no YAML files in {s}: run `bun run gen:test-data` from the repo root\n", .{dir_path});
        return error.NoTestData;
    }

    const suites = try arena.alloc(Suite(Case), paths.items.len);
    for (paths.items, suites) |path, *suite| {
        const text = try dir.readFileAlloc(io, path, arena, .limited(64 * 1024 * 1024));
        var diag: yaml.Diagnostics = .{};
        const cases = yaml.parseAs(?[]const Case, arena, text, &diag) catch |err| {
            std.debug.print("{s}/{s}:{d}: {s}\n", .{ dir_path, path, diag.line, diag.message });
            return err;
        };
        suite.* = .{ .file = path, .cases = cases orelse &.{} };
    }
    return suites;
}

test {
    _ = yaml;
}
