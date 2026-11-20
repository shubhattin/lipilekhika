//! The `test_data/` cases (converted to JSON by `scripts/yaml_to_json.ts`, see `build.zig`).
//!
//! Like the Rust tests: every transliteration case forward (and back for `reversible` ones), with
//! the same skips. Every failure is listed (up to a limit) before the test fails.

const std = @import("std");
const lipi = @import("lipilekhika");
const build_options = @import("build_options");

const testing = std.testing;
const gpa = testing.allocator;

const Options = std.json.ArrayHashMap(bool);

pub const TransliterationCase = struct {
    index: []const u8,
    from: []const u8,
    to: []const u8,
    input: []const u8,
    output: []const u8,
    options: ?Options = null,
    reversible: ?bool = null,
    todo: ?bool = null,
};

pub fn Suite(comptime Case: type) type {
    return struct { file: []const u8, cases: []const Case };
}

/// Reads `<test data json dir>/<name>` into `arena`.
pub fn readSuites(comptime Case: type, arena: std.mem.Allocator, name: []const u8) ![]const Suite(Case) {
    var dir = try std.Io.Dir.cwd().openDir(testing.io, build_options.test_data_json, .{});
    defer dir.close(testing.io);
    const text = try dir.readFileAlloc(testing.io, name, arena, .limited(256 * 1024 * 1024));
    return std.json.parseFromSliceLeaky([]const Suite(Case), arena, text, .{});
}

pub fn customOptions(options: ?Options) !?lipi.CustomOptions {
    const map = options orelse return null;
    var out: lipi.CustomOptions = .{};
    for (map.map.keys(), map.map.values()) |k, v| try out.setByKey(k, v);
    return out;
}

fn script(name: []const u8) !lipi.Script {
    return lipi.Script.fromName(name) orelse {
        std.debug.print("unknown script {s}\n", .{name});
        return error.UnknownScript;
    };
}

fn containsVedicSvara(s: []const u8) bool {
    for ([_][]const u8{ "॒", "॑", "᳚", "᳛" }) |sv| {
        if (std.mem.indexOf(u8, s, sv) != null) return true;
    }
    return false;
}

const max_failures_shown = 40;

test "transliteration test data" {
    var arena_state: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena_state.deinit();
    const suites = try readSuites(TransliterationCase, arena_state.allocator(), "transliteration.json");

    var t: lipi.Transliterator = .init(gpa);
    defer t.deinit();
    var t_back: lipi.Transliterator = .init(gpa);
    defer t_back.deinit();

    var total: usize = 0;
    var skipped: usize = 0;
    var forward_passed: usize = 0;
    var reverse_asserts: usize = 0;
    var reverse_passed: usize = 0;
    var failures: usize = 0;

    for (suites) |suite| {
        const base = std.fs.path.basename(suite.file);
        for (suite.cases) |case| {
            total += 1;
            if (case.todo orelse false) {
                skipped += 1;
                continue;
            }
            const from = try script(case.from);
            const to = try script(case.to);
            const options = try customOptions(case.options);
            const result = try t.transliterate(case.input, from, to, options);

            if (std.mem.startsWith(u8, base, "auto") and std.mem.eql(u8, case.to, "Tamil-Extended") and containsVedicSvara(result)) {
                skipped += 1;
                continue;
            }

            if (std.mem.eql(u8, result, case.output)) {
                forward_passed += 1;
            } else {
                failures += 1;
                if (failures <= max_failures_shown) {
                    std.debug.print("\n✗ {s} #{s} {s} -> {s}\n  input:    {s}\n  expected: {s}\n  actual:   {s}\n", .{ suite.file, case.index, case.from, case.to, case.input, case.output, result });
                }
            }

            if (case.reversible orelse false) {
                reverse_asserts += 1;
                const reversed = try t_back.transliterate(result, to, from, options);
                if (std.mem.eql(u8, reversed, case.input)) {
                    reverse_passed += 1;
                } else {
                    failures += 1;
                    if (failures <= max_failures_shown) {
                        std.debug.print("\n✗ {s} #{s} (reverse) {s} -> {s}\n  input:    {s}\n  expected: {s}\n  actual:   {s}\n", .{ suite.file, case.index, case.to, case.from, result, case.input, reversed });
                    }
                }
            }
        }
    }

    if (failures != 0) {
        std.debug.print("\nTransliteration: files={d} cases={d} skipped={d} forward_passed={d} reverse_passed={d}/{d} failures={d}\n", .{ suites.len, total, skipped, forward_passed, reverse_passed, reverse_asserts, failures });
    }
    // the same counts as the Rust tests
    try testing.expectEqual(84, skipped);
    try testing.expectEqual(0, failures);
}

const max_typing_failures_shown = 20;

test "typing emulation of the Normal transliteration cases" {
    var arena_state: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena_state.deinit();
    const suites = try readSuites(TransliterationCase, arena_state.allocator(), "transliteration.json");

    var total: usize = 0;
    var skipped: usize = 0;
    var failures: usize = 0;
    for (suites) |suite| {
        if (!std.mem.startsWith(u8, suite.file, "auto-nor-brahmic/") and !std.mem.startsWith(u8, suite.file, "auto-nor-other/")) continue;
        for (suite.cases) |case| {
            if (case.todo orelse false) continue;
            if (!std.mem.eql(u8, case.from, "Normal") or std.mem.eql(u8, case.to, "Normal")) continue;
            total += 1;
            const result = try lipi.emulateTyping(gpa, case.input, try script(case.to), .{});
            defer gpa.free(result);
            if (std.mem.eql(u8, case.to, "Tamil-Extended") and containsVedicSvara(result)) {
                skipped += 1;
                continue;
            }
            if (!std.mem.eql(u8, result, case.output)) {
                failures += 1;
                if (failures <= max_typing_failures_shown) {
                    std.debug.print("\n✗ typing {s} #{s} -> {s}\n  input:    {s}\n  expected: {s}\n  actual:   {s}\n", .{ suite.file, case.index, case.to, case.input, case.output, result });
                }
            }
        }
    }
    if (failures != 0) std.debug.print("\nEmulate typing: total={d} skipped={d} failures={d}\n", .{ total, skipped, failures });
    try testing.expect(total > 0);
    try testing.expectEqual(0, failures);
}

const TypingCase = struct {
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

test "typing test data" {
    var arena_state: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena_state.deinit();
    const suites = try readSuites(TypingCase, arena_state.allocator(), "typing.json");

    var total: usize = 0;
    var failures: usize = 0;
    for (suites) |suite| {
        for (suite.cases) |case| {
            if (case.todo) continue;
            total += 1;
            var opts: lipi.TypingContextOptions = .{};
            if (case.options) |o| {
                if (o.useNativeNumerals) |v| opts.use_native_numerals = v;
                if (o.includeInherentVowel) |v| opts.include_inherent_vowel = v;
                if (o.autoContextTClearTimeMs) |v| opts.auto_context_clear_time_ms = v;
            }
            const s = try script(case.script);
            const result = try lipi.emulateTyping(gpa, case.text, s, opts);
            defer gpa.free(result);
            if (!std.mem.eql(u8, result, case.output)) {
                failures += 1;
                std.debug.print("\n✗ typing {s} #{s} ({s})\n  input:    {s}\n  expected: {s}\n  actual:   {s}\n", .{ suite.file, case.index, case.script, case.text, case.output, result });
                continue;
            }
            if (case.preserve_check) {
                // back to Normal with `all_to_normal:preserve_specific_chars`
                const preserved = try lipi.transliterate(gpa, result, s, .normal, .{ .all_to_normal_preserve_specific_chars = true });
                defer gpa.free(preserved);
                if (!std.mem.eql(u8, preserved, case.text)) {
                    failures += 1;
                    std.debug.print("\n✗ preserve check {s} #{s} ({s})\n  expected: {s}\n  actual:   {s}\n", .{ suite.file, case.index, case.script, case.text, preserved });
                }
            }
        }
    }
    try testing.expect(total > 0);
    try testing.expectEqual(0, failures);
}

const ContextCase = struct { index: []const u8, text: []const u8, context: usize };

test "typing context length test data" {
    var arena_state: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena_state.deinit();
    const suites = try readSuites(ContextCase, arena_state.allocator(), "typing_context.json");

    var total: usize = 0;
    for (suites) |suite| {
        for (suite.cases) |case| {
            total += 1;
            const r = try lipi.internal.transliterateTypingMode(gpa, case.text, .devanagari, .{});
            defer gpa.free(r.output);
            testing.expectEqual(case.context, r.context_length) catch |err| {
                std.debug.print("\n✗ context {s} #{s} \"{s}\"\n", .{ suite.file, case.index, case.text });
                return err;
            };
        }
    }
    try testing.expect(total > 0);
}
