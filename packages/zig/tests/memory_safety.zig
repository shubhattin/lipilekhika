//! Dedicated memory-safety, leak, use-after-free, double-free, OOM-recovery, and concurrency
//! audit suite (`zig build test-mem`).
//!
//! Uses Zig's hardened `DebugAllocator` with `safety = true`, `never_unmap = true`, and
//! `retain_metadata = true` so freed allocations stay poisoned (`0xaa`) and tracked for the
//! entire test run — catching use-after-free, double-free, invalid free (e.g. freeing a stack
//! buffer), size/alignment mismatches, and memory leaks.

const std = @import("std");
const Allocator = std.mem.Allocator;
const lipi = @import("lipilekhika");
const testing = std.testing;

const HardenedAllocator = std.heap.DebugAllocator(.{
    .safety = true,
    .never_unmap = true,
    .retain_metadata = true,
    .thread_safe = true,
});

/// Pages which are never moved. (`never_unmap` counts on an address not being used again, but when a
/// large allocation is moved by `remap` its old pages are unmapped, and a later one can get them:
/// `DebugAllocator` then fails an assertion of its own.) The old memory of a list that grew also
/// stays poisoned this way.
const unmovable_pages: Allocator = .{
    .ptr = std.heap.page_allocator.ptr,
    .vtable = &.{
        .alloc = std.heap.page_allocator.vtable.alloc,
        .resize = std.heap.page_allocator.vtable.resize,
        .remap = Allocator.noRemap,
        .free = std.heap.page_allocator.vtable.free,
    },
};

fn repeatText(gpa: Allocator, unit: []const u8, count: usize) ![]u8 {
    const out = try gpa.alloc(u8, unit.len * count);
    for (0..count) |i| {
        @memcpy(out[i * unit.len ..][0..unit.len], unit);
    }
    return out;
}

test "hardened DebugAllocator: large (>16 KB) stack-to-heap spillover across all paths" {
    var dba: HardenedAllocator = .{ .backing_allocator = unmovable_pages };
    defer std.debug.assert(dba.deinit() == .ok);
    const gpa = dba.allocator();

    // Inputs larger than the buffers on the stack (4 KB for a text, 6 KB for typing): the output moves
    // to the heap.
    const dev_big = try repeatText(gpa, "नमस्कारः श्रीकृष्णः क्षत्रियः १२३ ", 400);
    defer gpa.free(dev_big);
    const nor_big = try repeatText(gpa, "namaskAraH shrIkRShNaH kShatriyaH 123 ", 500);
    defer gpa.free(nor_big);
    const iast_big = try repeatText(gpa, "namaskāraḥ śrīkṛṣṇaḥ kṣatriyaḥ oṃ logoṃ 123 ", 400);
    defer gpa.free(iast_big);
    const taext_big = try repeatText(gpa, "க்²ரு॑² கௌ⁴ம் ல்ரி² 123 ", 350);
    defer gpa.free(taext_big);

    // 1. `transliterate` between every type of scripts, with Tamil-Extended and custom options
    const Cases = [_]struct { []const u8, lipi.Script, lipi.Script, ?lipi.CustomOptions }{
        .{ dev_big, .devanagari, .telugu, null },
        .{ dev_big, .devanagari, .brahmi, null },
        .{ nor_big, .normal, .devanagari, null },
        .{ dev_big, .devanagari, .normal, null },
        .{ iast_big, .iast, .slp1, null },
        .{ taext_big, .tamil_extended, .devanagari, null },
        .{ dev_big, .devanagari, .tamil_extended, null },
        .{ dev_big, .devanagari, .normal, .{ .all_to_normal_replace_pancham_varga_varna_with_n = true } },
        .{ nor_big, .normal, .sinhala, .{ .all_to_sinhala_use_conjunct_enabling_halant = true } },
        .{ dev_big, .devanagari, .devanagari, null },
    };

    var reused: lipi.Transliterator = .init(gpa);
    defer reused.deinit();

    for (Cases) |c| {
        const owned = try lipi.transliterate(gpa, c[0], c[1], c[2], c[3]);
        defer gpa.free(owned);
        try testing.expect(std.unicode.utf8ValidateSlice(owned));

        const borrowed = try reused.transliterate(c[0], c[1], c[2], c[3]);
        try testing.expectEqualStrings(owned, borrowed);

        const units = try std.unicode.utf8ToUtf16LeAlloc(gpa, c[0]);
        defer gpa.free(units);
        const utf16 = try lipi.transliterateUtf16(gpa, units, c[1], c[2], c[3]);
        defer gpa.free(utf16);
        const utf8 = try std.unicode.utf16LeToUtf8Alloc(gpa, utf16);
        defer gpa.free(utf8);
        try testing.expectEqualStrings(owned, utf8);
    }

    // 2. Large `emulateTyping` spillover (>6 KB output)
    const typed_dev = try lipi.emulateTyping(gpa, nor_big[0..4000], .devanagari, .{});
    defer gpa.free(typed_dev);
    const direct_dev = try lipi.transliterate(gpa, nor_big[0..4000], .normal, .devanagari, null);
    defer gpa.free(direct_dev);
    try testing.expectEqualStrings(direct_dev, typed_dev);

    const typed_iast = try lipi.emulateTyping(gpa, nor_big[0..4000], .iast, .{});
    defer gpa.free(typed_iast);
    try testing.expect(std.unicode.utf8ValidateSlice(typed_iast));
}

test "OOM fault injection on stack-to-heap spillover and Transliterator recovery" {
    var dba: HardenedAllocator = .{ .backing_allocator = unmovable_pages };
    defer std.debug.assert(dba.deinit() == .ok);
    const backing = dba.allocator();

    // Prepare >5 KB inputs outside the failing allocator so every failure occurs inside the library.
    const dev_big = try repeatText(backing, "नमस्कारः श्रीकृष्णः ", 180);
    defer backing.free(dev_big);
    const nor_big = try repeatText(backing, "namaskAraH shrIkRShNaH ", 180);
    defer backing.free(nor_big);
    const iast_big = try repeatText(backing, "saṃskṛtam logoṃ ", 320);
    defer backing.free(iast_big);

    try testing.checkAllAllocationFailures(backing, struct {
        fn run(gpa: Allocator, dev: []const u8, nor: []const u8, iast: []const u8) !void {
            // Outputs larger than the 4 KB buffer on the stack
            const a = try lipi.transliterate(gpa, dev, .devanagari, .telugu, null);
            gpa.free(a);
            const b = try lipi.transliterate(gpa, nor, .normal, .devanagari, null);
            gpa.free(b);
            const c = try lipi.transliterate(gpa, dev, .devanagari, .normal, null);
            gpa.free(c);
            const d = try lipi.transliterate(gpa, iast, .iast, .slp1, null);
            gpa.free(d);
            // Custom rules (the start of each text written is kept)
            const e = try lipi.transliterate(gpa, "रञ्जितरङ्ग", .devanagari, .normal, .{
                .all_to_normal_replace_pancham_varga_varna_with_n = true,
                .all_to_normal_replace_avagraha_with_a = true,
            });
            gpa.free(e);
            const f = try lipi.transliterate(gpa, "kSha", .romanized, .sinhala, .{
                .all_to_sinhala_use_conjunct_enabling_halant = true,
            });
            gpa.free(f);
            // Transliterator reuse across multiple scripts
            var t: lipi.Transliterator = .init(gpa);
            defer t.deinit();
            _ = try t.transliterate(nor, .normal, .devanagari, null);
            _ = try t.transliterate(dev, .devanagari, .telugu, null);
            _ = try t.transliterate("க்²ரு॑²", .tamil_extended, .devanagari, null);
        }
    }.run, .{ dev_big, nor_big, iast_big });
}

test "Transliterator remains valid and leak-free after OOM and invalid UTF-8" {
    var dba: HardenedAllocator = .{ .backing_allocator = unmovable_pages };
    defer std.debug.assert(dba.deinit() == .ok);
    const backing = dba.allocator();

    const big = try repeatText(backing, "namaskAraH ", 600);
    defer backing.free(big);

    var fail_index: usize = 0;
    while (fail_index < 32) : (fail_index += 1) {
        var failing: std.testing.FailingAllocator = .init(backing, .{ .fail_index = fail_index });
        const gpa = failing.allocator();
        var t: lipi.Transliterator = .init(gpa);
        defer t.deinit();

        _ = t.transliterate(big, .normal, .devanagari, null) catch |err| switch (err) {
            error.OutOfMemory => {
                // Allow subsequent allocations to succeed and verify the instance still works.
                failing.fail_index = std.math.maxInt(usize);
                try testing.expectError(error.InvalidUtf8, t.transliterate("ka\xFF", .normal, .devanagari, null));
                const ok = try t.transliterate("namaste", .normal, .devanagari, null);
                try testing.expectEqualStrings("नमस्ते", ok);
                continue;
            },
            else => return err,
        };
        if (!failing.has_induced_failure) break;
    }
}

test "TypingContext OOM recovery across Brahmic, Other, Tamil-Extended, and option changes" {
    var dba: HardenedAllocator = .{ .backing_allocator = unmovable_pages };
    defer std.debug.assert(dba.deinit() == .ok);
    const backing = dba.allocator();

    const scripts_to_test = [_]lipi.Script{ .devanagari, .iast, .romanized, .tamil_extended };
    const sample = "namaskAraH kAUM kakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakakaka 123";

    for (scripts_to_test) |sc| {
        const expected = try lipi.emulateTyping(backing, sample, sc, .{});
        defer backing.free(expected);

        var fail_index: usize = 0;
        while (true) : (fail_index += 1) {
            var failing: std.testing.FailingAllocator = .init(backing, .{ .fail_index = fail_index });
            const gpa = failing.allocator();
            var ctx: lipi.TypingContext = .init(gpa, sc, .{});
            defer ctx.deinit();

            var acc: std.ArrayList(u8) = .empty;
            defer acc.deinit(backing);

            var i: usize = 0;
            while (i < sample.len) {
                const len = std.unicode.utf8ByteSequenceLength(sample[i]) catch unreachable;
                const cp = std.unicode.utf8Decode(sample[i..][0..len]) catch unreachable;
                i += len;

                const diff = ctx.takeKeyInputChar(cp) catch |err| switch (err) {
                    error.OutOfMemory => retry: {
                        failing.fail_index = std.math.maxInt(usize);
                        break :retry try ctx.takeKeyInputChar(cp);
                    },
                    else => return err,
                };
                var del = diff.to_delete_chars_count;
                while (del > 0 and acc.items.len > 0) : (del -= 1) {
                    var j = acc.items.len - 1;
                    while (j > 0 and (acc.items[j] & 0xC0) == 0x80) j -= 1;
                    acc.items.len = j;
                }
                try acc.appendSlice(backing, diff.diff_add_text);
            }
            try testing.expectEqualStrings(expected, acc.items);
            if (!failing.has_induced_failure) break;
        }
    }
}

test "TypingContext option toggles mid-word stay consistent with checkpoint invalidation" {
    var dba: HardenedAllocator = .{ .backing_allocator = unmovable_pages };
    defer std.debug.assert(dba.deinit() == .ok);
    const gpa = dba.allocator();

    var ctx: lipi.TypingContext = .init(gpa, .devanagari, .{});
    defer ctx.deinit();

    _ = try ctx.takeKeyInput("n");
    _ = try ctx.takeKeyInput("a");
    _ = try ctx.takeKeyInput("m");
    ctx.updateIncludeInherentVowel(true);
    const d1 = try ctx.takeKeyInput("k");
    try testing.expect(std.unicode.utf8ValidateSlice(d1.diff_add_text));
    ctx.updateUseNativeNumerals(false);
    const d2 = try ctx.takeKeyInput("1");
    try testing.expectEqualStrings("1", d2.diff_add_text);
    ctx.clearContext();
    try testing.expectEqual(@as(usize, 0), ctx.curr_context_length);
}

test "concurrent multi-threaded stress test under thread-safe hardened DebugAllocator" {
    var dba: HardenedAllocator = .{ .backing_allocator = unmovable_pages };
    defer std.debug.assert(dba.deinit() == .ok);
    const gpa = dba.allocator();

    const Worker = struct {
        fn run(alloc: Allocator, tid: usize, failed: *std.atomic.Value(bool)) void {
            runInner(alloc, tid) catch |err| {
                std.debug.print("worker {d} failed: {t}\n", .{ tid, err });
                failed.store(true, .release);
            };
        }

        fn runInner(alloc: Allocator, tid: usize) !void {
            lipi.preloadScriptData();
            var t1: lipi.Transliterator = .init(alloc);
            defer t1.deinit();
            var t2: lipi.Transliterator = .init(alloc);
            defer t2.deinit();
            var ctx: lipi.TypingContext = .init(alloc, .devanagari, .{});
            defer ctx.deinit();

            for (0..200) |iter| {
                const out = try lipi.transliterate(alloc, "namaskAraH shrIkRShNaH", .normal, .devanagari, null);
                defer alloc.free(out);
                try testing.expectEqualStrings("नमस्कारः श्रीकृष्णः", out);

                const tel = try t1.transliterate(out, .devanagari, .telugu, null);
                try testing.expect(tel.len > 0);

                const back = try t2.transliterate(tel, .telugu, .iast, null);
                try testing.expect(back.len > 0);

                _ = lipi.getAllOptions(.devanagari, .telugu);
                _ = lipi.getSchwaStatusForScript(.devanagari);

                if ((iter + tid) % 5 == 0) {
                    ctx.clearContext();
                    for ("namaste ") |ch| {
                        const diff = try ctx.takeKeyInputChar(ch);
                        try testing.expect(std.unicode.utf8ValidateSlice(diff.diff_add_text));
                    }
                }
            }
        }
    };

    var failed: std.atomic.Value(bool) = .init(false);
    var threads: [8]std.Thread = undefined;
    for (&threads, 0..) |*th, i| {
        th.* = try std.Thread.spawn(.{}, Worker.run, .{ gpa, i, &failed });
    }
    for (threads) |th| th.join();
    try testing.expect(!failed.load(.acquire));
}

test "invalid UTF-8 boundary cases never read out of bounds or leak" {
    var dba: HardenedAllocator = .{ .backing_allocator = unmovable_pages };
    defer std.debug.assert(dba.deinit() == .ok);
    const gpa = dba.allocator();

    const bad_inputs = [_][]const u8{
        "\x80",
        "\xBF",
        "\xC0\xAF",
        "\xC1\xBF",
        "\xC2",
        "\xE0",
        "\xE0\xA4",
        "\xE0\x80\x80",
        "\xE0\x9F\xBF",
        "\xED\xA0\x80",
        "\xED\xBF\xBF",
        "\xF0",
        "\xF0\x90",
        "\xF0\x90\x80",
        "\xF0\x80\x80\x80",
        "\xF4\x90\x80\x80",
        "\xF5\x80\x80\x80",
        "\xFF",
        "नमस्ते\xE0\xA4",
        "क\xE0",
        "namaste\xC2",
        "k\xFF",
        "saṃskṛtam\xF0\x90",
    };

    const pairs = [_]struct { lipi.Script, lipi.Script }{
        .{ .devanagari, .telugu },
        .{ .normal, .devanagari },
        .{ .devanagari, .normal },
        .{ .iast, .slp1 },
        .{ .tamil_extended, .devanagari },
        .{ .devanagari, .devanagari },
    };

    var t: lipi.Transliterator = .init(gpa);
    defer t.deinit();

    for (bad_inputs) |bad| {
        for (pairs) |p| {
            try testing.expectError(error.InvalidUtf8, lipi.transliterate(gpa, bad, p[0], p[1], null));
            try testing.expectError(error.InvalidUtf8, t.transliterate(bad, p[0], p[1], null));
        }
        try testing.expectError(error.InvalidUtf8, lipi.emulateTyping(gpa, bad, .devanagari, .{}));
    }
}
