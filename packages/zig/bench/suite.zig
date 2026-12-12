//! The statistical benchmark suite (`zig build bench`), with the workloads of the Rust criterion
//! bench (`packages/rust/src/benches/benchmark.rs`) over the `test_data/` cases (read with the YAML
//! reader of `tests/yaml.zig`, outside the timed runs).
//!
//!   zig build bench                          # run, compare with the previous run
//!   zig build bench -- --save main           # also save the results as `main`
//!   zig build bench -- --baseline main       # compare with the saved `main`
//!   zig build bench -- --filter typing --samples 50
//!   zig build bench -- --warmup-ms 0 --samples 20   # a fixed amount of work (for `perf stat`)
//!
//! The results are saved in `bench-results/` (gitignored): `last.json` and the named ones.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const lipi = @import("lipilekhika");
const build_options = @import("build_options");
const test_cases = @import("test_cases");
const harness = @import("harness.zig");

const n_threads = 10;

const Case = struct {
    input: []const u8,
    from_name: []const u8,
    from: lipi.Script,
    to: lipi.Script,
    options: ?lipi.CustomOptions,
};

const TypingCase = struct {
    text: []const u8,
    script: lipi.Script,
    options: lipi.TypingContextOptions,
};

// ---- workloads ----

/// Every case, one-shot (`transliterate` allocates the output, like the Rust bench).
fn transliterationAllCases(gpa: Allocator, cases: []const Case) !void {
    for (cases) |c| {
        const out = try lipi.transliterate(gpa, c.input, c.from, c.to, c.options);
        std.mem.doNotOptimizeAway(out.ptr);
        gpa.free(out);
    }
}

/// Every case with one `Transliterator` (its buffers are reused: no allocation per case).
fn transliterationReuse(gpa: Allocator, cases: []const Case) !void {
    var t: lipi.Transliterator = .init(gpa);
    defer t.deinit();
    for (cases) |c| {
        const out = try t.transliterate(c.input, c.from, c.to, c.options);
        std.mem.doNotOptimizeAway(out.ptr);
    }
}

fn transliterationChunk(gpa: Allocator, cases: []const Case, err: *?anyerror) void {
    transliterationAllCases(gpa, cases) catch |e| {
        err.* = e;
    };
}

/// The cases split over `n_threads` threads.
fn transliterationMulti(gpa: Allocator, cases: []const Case) !void {
    const chunk = @max(1, std.math.divCeil(usize, cases.len, n_threads) catch unreachable);
    var threads: [n_threads]?std.Thread = @splat(null);
    var errs: [n_threads]?anyerror = @splat(null);
    var start: usize = 0;
    for (&threads, &errs) |*t, *e| {
        if (start >= cases.len) break;
        const end = @min(cases.len, start + chunk);
        t.* = try std.Thread.spawn(.{}, transliterationChunk, .{ gpa, cases[start..end], e });
        start = end;
    }
    for (threads) |t| if (t) |th| th.join();
    for (errs) |e| if (e) |err| return err;
}

fn typingNormalToOthers(gpa: Allocator, cases: []const Case) !void {
    for (cases) |c| {
        if (!std.mem.eql(u8, c.from_name, "Normal")) continue;
        const out = try lipi.emulateTyping(gpa, c.input, c.to, .{});
        std.mem.doNotOptimizeAway(out.ptr);
        gpa.free(out);
    }
}

fn typingOthersToNormal(gpa: Allocator, cases: []const TypingCase) !void {
    for (cases) |c| {
        const out = try lipi.emulateTyping(gpa, c.text, c.script, c.options);
        std.mem.doNotOptimizeAway(out.ptr);
        gpa.free(out);
    }
}

// ---- test data ----

/// The suites of `test_data/<sub_dir>` (not its folder `skip_dir`).
fn load(comptime C: type, io: Io, arena: Allocator, sub_dir: []const u8, skip_dir: ?[]const u8) ![]const test_cases.Suite(C) {
    const dir = try std.fs.path.join(arena, &.{ build_options.test_data, sub_dir });
    return test_cases.loadSuites(C, io, arena, dir, skip_dir);
}

fn script(name: []const u8) !lipi.Script {
    return lipi.Script.fromName(name) orelse error.UnknownScript;
}

pub fn main(init: std.process.Init) !void {
    const arena = init.arena.allocator();
    const io = init.io;
    const args = try init.minimal.args.toSlice(arena);

    var config: harness.Config = .{};
    var filter: ?[]const u8 = null;
    var save_name: ?[]const u8 = null;
    var baseline_name: []const u8 = "last";
    var categories = false;
    var i: usize = 1;
    while (i < args.len) : (i += 1) {
        const a = args[i];
        if (std.mem.eql(u8, a, "--filter") and i + 1 < args.len) {
            i += 1;
            filter = args[i];
        } else if (std.mem.eql(u8, a, "--save") and i + 1 < args.len) {
            i += 1;
            save_name = args[i];
        } else if (std.mem.eql(u8, a, "--baseline") and i + 1 < args.len) {
            i += 1;
            baseline_name = args[i];
        } else if (std.mem.eql(u8, a, "--warmup-ms") and i + 1 < args.len) {
            i += 1;
            config.warmup_ns = try std.fmt.parseInt(u64, args[i], 10) * std.time.ns_per_ms;
        } else if (std.mem.eql(u8, a, "--samples") and i + 1 < args.len) {
            i += 1;
            config.samples = try std.fmt.parseInt(usize, args[i], 10);
        } else if (std.mem.eql(u8, a, "--categories")) {
            categories = true;
        } else {
            std.log.err("unknown argument {s} (--filter <text>, --save <name>, --baseline <name>, --samples <n>, --warmup-ms <n>, --categories)", .{a});
            std.process.exit(2);
        }
    }

    // the cases, parsed once (outside the timed runs)
    var cases: std.ArrayList(Case) = .empty;
    for (try load(test_cases.TransliterationCase, io, arena, "transliteration", null)) |suite| {
        for (suite.cases) |c| {
            if (c.todo orelse false) continue;
            var options: ?lipi.CustomOptions = null;
            if (c.options) |m| {
                var o: lipi.CustomOptions = .{};
                for (m.keys, m.values) |k, v| try o.setByKey(k, v);
                options = o;
            }
            try cases.append(arena, .{ .input = c.input, .from_name = c.from, .from = try script(c.from), .to = try script(c.to), .options = options });
        }
    }
    var typing_cases: std.ArrayList(TypingCase) = .empty;
    for (try load(test_cases.TypingCase, io, arena, "typing", "context")) |suite| {
        for (suite.cases) |c| {
            if (c.todo) continue;
            var opts: lipi.TypingContextOptions = .{};
            if (c.options) |o| {
                if (o.useNativeNumerals) |v| opts.use_native_numerals = v;
                if (o.includeInherentVowel) |v| opts.include_inherent_vowel = v;
                if (o.autoContextTClearTimeMs) |v| opts.auto_context_clear_time_ms = v;
            }
            try typing_cases.append(arena, .{ .text = c.text, .script = try script(c.script), .options = opts });
        }
    }
    lipi.preloadScriptData();

    var results: std.ArrayList(harness.Result) = .empty;
    const selected = struct {
        fn f(flt: ?[]const u8, name: []const u8) bool {
            return if (flt) |x| std.mem.indexOf(u8, name, x) != null else true;
        }
    }.f;

    if (categories) {
        const isStd = struct {
            fn f(s: lipi.Script) bool {
                return switch (s) {
                    .slp1, .harvard_kyoto, .itrans, .iast => true,
                    else => false,
                };
            }
        }.f;
        const isOther = struct {
            fn f(s: lipi.Script) bool {
                return switch (s) {
                    .normal, .romanized, .slp1, .harvard_kyoto, .itrans, .iast => true,
                    else => false,
                };
            }
        }.f;
        var b2b: std.ArrayList(Case) = .empty;
        var o2b: std.ArrayList(Case) = .empty;
        var b2o: std.ArrayList(Case) = .empty;
        var std_cases: std.ArrayList(Case) = .empty;
        var opt_cases: std.ArrayList(Case) = .empty;
        var ta_cases: std.ArrayList(Case) = .empty;
        for (cases.items) |c| {
            if (c.options != null) {
                try opt_cases.append(arena, c);
            } else if (c.from == .tamil_extended or c.to == .tamil_extended) {
                try ta_cases.append(arena, c);
            } else if (isStd(c.from) or isStd(c.to)) {
                try std_cases.append(arena, c);
            } else if (!isOther(c.from) and !isOther(c.to)) {
                try b2b.append(arena, c);
            } else if (isOther(c.from) and !isOther(c.to)) {
                try o2b.append(arena, c);
            } else if (!isOther(c.from) and isOther(c.to)) {
                try b2o.append(arena, c);
            }
        }
        const cats = [_]struct { []const u8, []const Case }{
            .{ "cat_brahmic_to_brahmic", b2b.items },
            .{ "cat_other_to_brahmic", o2b.items },
            .{ "cat_brahmic_to_other", b2o.items },
            .{ "cat_standard_schemes", std_cases.items },
            .{ "cat_custom_options", opt_cases.items },
            .{ "cat_tamil_extended", ta_cases.items },
        };
        for (cats) |cat| {
            if (selected(filter, cat[0])) {
                try results.append(arena, try harness.bench(io, arena, config, cat[0], true, transliterationAllCases, .{cat[1]}));
            }
        }
    } else {
        if (selected(filter, "transliteration_all_cases"))
            try results.append(arena, try harness.bench(io, arena, config, "transliteration_all_cases", true, transliterationAllCases, .{cases.items}));
        if (selected(filter, "transliteration_reuse"))
            try results.append(arena, try harness.bench(io, arena, config, "transliteration_reuse", true, transliterationReuse, .{cases.items}));
        if (selected(filter, "transliter_multi"))
            try results.append(arena, try harness.bench(io, arena, config, "transliter_multi", false, transliterationMulti, .{cases.items}));
        if (selected(filter, "typing_emulation_normal_to_others"))
            try results.append(arena, try harness.bench(io, arena, config, "typing_emulation_normal_to_others", true, typingNormalToOthers, .{cases.items}));
        if (selected(filter, "typing_emulation_others_to_normal"))
            try results.append(arena, try harness.bench(io, arena, config, "typing_emulation_others_to_normal", true, typingOthersToNormal, .{typing_cases.items}));
    }

    const baseline_path = try std.fmt.allocPrint(arena, "bench-results/{s}.json", .{baseline_name});
    const baseline = harness.load(io, arena, baseline_path);

    var stdout_buf: [4096]u8 = undefined;
    var stdout: Io.File.Writer = .init(.stdout(), io, &stdout_buf);
    const w = &stdout.interface;
    try w.print("{d} transliteration cases, {d} typing cases, {d} samples (change: median vs bench-results/{s}.json)\n\n", .{ cases.items.len, typing_cases.items.len, config.samples, baseline_name });
    try harness.report(w, results.items, baseline);
    try w.flush();

    try harness.save(io, arena, "bench-results/last.json", results.items);
    if (save_name) |n| try harness.save(io, arena, try std.fmt.allocPrint(arena, "bench-results/{s}.json", .{n}), results.items);
}
