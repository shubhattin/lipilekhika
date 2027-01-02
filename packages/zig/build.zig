const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});

    // ---- the library ----
    const mod = b.addModule("lipilekhika", .{
        .root_source_file = b.path("src/root.zig"),
        .target = target,
        .optimize = optimize,
    });

    // ---- zig build gen-data ----
    const datagen = b.addExecutable(.{
        .name = "datagen",
        .root_module = b.createModule(.{
            .root_source_file = b.path("datagen/main.zig"),
            .target = b.graph.host,
            .optimize = .Debug,
        }),
    });
    const run_datagen = b.addRunArtifact(datagen);
    run_datagen.setCwd(b.path("."));
    run_datagen.has_side_effects = true;
    run_datagen.addPassthruArgs();
    const gen_step = b.step("gen-data", "Generate src/generated/{scripts,custom_options}.zig from data/ (--check: only check them)");
    gen_step.dependOn(&run_datagen.step);

    // ---- zig build test ----
    const test_step = b.step("test", "Run the unit tests and the test_data cases");
    const unit_tests = b.addTest(.{ .root_module = mod });
    const run_unit_tests = b.addRunArtifact(unit_tests);
    test_step.dependOn(&run_unit_tests.step);
    // only the unit tests (no Bun, no test data): `zig build test-unit --fuzz` fuzzes them
    const unit_step = b.step("test-unit", "Run the unit tests only (with --fuzz: fuzz them)");
    unit_step.dependOn(&run_unit_tests.step);

    // The test data (`test_data/`, `bun run gen:test-data` from the repo root) is YAML: the tests
    // read it with their own YAML reader (`tests/yaml.zig`, not part of the library) when they
    // run. Zig does not see a change in those files, so these tests always run (no cached result).
    const test_options = b.addOptions();
    test_options.addOptionPathUntracked("test_data", b.path("../../test_data"));
    const data_tests = b.addTest(.{
        .name = "test_data",
        .root_module = b.createModule(.{
            .root_source_file = b.path("tests/test_data.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{
                .{ .name = "lipilekhika", .module = mod },
                .{ .name = "test_cases", .module = testCases(b, target, optimize) },
                .{ .name = "build_options", .module = test_options.createModule() },
            },
        }),
    });
    const run_data_tests = b.addRunArtifact(data_tests);
    run_data_tests.has_side_effects = true;
    test_step.dependOn(&run_data_tests.step);
    // the tests of the YAML reader itself
    const yaml_tests = b.addTest(.{ .name = "yaml", .root_module = testCases(b, target, optimize) });
    test_step.dependOn(&b.addRunArtifact(yaml_tests).step);

    // ---- zig build test-mem ----
    // Dedicated memory-safety, leak, UAF/double-free, OOM-recovery, and concurrency audit
    // using Zig's hardened DebugAllocator (safety + never_unmap + retain_metadata).
    const mem_tests = b.addTest(.{
        .name = "memory_safety",
        .root_module = b.createModule(.{
            .root_source_file = b.path("tests/memory_safety.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{.{ .name = "lipilekhika", .module = mod }},
        }),
    });
    const run_mem_tests = b.addRunArtifact(mem_tests);
    const mem_step = b.step("test-mem", "Run hardened memory-safety, leak, OOM, and concurrency tests");
    mem_step.dependOn(&run_mem_tests.step);
    test_step.dependOn(&run_mem_tests.step);

    // ---- zig build bench ----
    // Always optimized (ReleaseFast), whatever `-Doptimize` is.
    const bench_mod = b.addModule("lipilekhika_bench", .{
        .root_source_file = b.path("src/root.zig"),
        .target = target,
        .optimize = .ReleaseFast,
    });
    const bench_exe = b.addExecutable(.{
        .name = "bench",
        .root_module = b.createModule(.{
            .root_source_file = b.path("bench/suite.zig"),
            .target = target,
            .optimize = .ReleaseFast,
            // (only for its threads, which are the ones of the Rust bench: glibc keeps the stacks of
            // threads that ended, Zig maps new ones. All else is the same without it.)
            .link_libc = true,
            .imports = &.{
                .{ .name = "lipilekhika", .module = bench_mod },
                .{ .name = "test_cases", .module = testCases(b, target, .ReleaseFast) },
                .{ .name = "build_options", .module = test_options.createModule() },
            },
        }),
    });
    const run_bench = b.addRunArtifact(bench_exe);
    run_bench.setCwd(b.path("."));
    run_bench.has_side_effects = true;
    run_bench.addPassthruArgs();
    // ---- zig build wasm ----
    // wasm32-freestanding builds of `wasm/exports.zig` (a C ABI, no generated JS glue), small and
    // fast: zig-out/wasm/lipilekhika-{small,fast}.wasm. (With SIMD (`simd128`) it was 1% faster
    // and 16 KB bigger: not used.)
    const wasm_step = b.step("wasm", "WebAssembly builds (zig-out/wasm/lipilekhika-small.wasm and -fast.wasm)");
    const wasm_target = b.resolveTargetQuery(.{ .cpu_arch = .wasm32, .os_tag = .freestanding });
    for ([_]struct { []const u8, std.builtin.Optimize }{ .{ "small", .ReleaseSmall }, .{ "fast", .ReleaseFast } }) |v| {
        const wasm_lib = b.createModule(.{
            .root_source_file = b.path("src/root.zig"),
            .target = wasm_target,
            .optimize = v[1],
            .strip = true,
            .single_threaded = true,
        });
        const wasm = b.addExecutable(.{
            .name = b.fmt("lipilekhika-{s}", .{v[0]}),
            .root_module = b.createModule(.{
                .root_source_file = b.path("wasm/exports.zig"),
                .target = wasm_target,
                .optimize = v[1],
                .strip = true,
                .single_threaded = true,
                .imports = &.{.{ .name = "lipilekhika", .module = wasm_lib }},
            }),
        });
        wasm.entry = .disabled;
        wasm.rdynamic = true;
        wasm.stack_size = 64 * 1024;
        wasm_step.dependOn(&b.addInstallArtifact(wasm, .{ .dest_dir = .{ .override = .{ .custom = "wasm" } } }).step);
    }

    const bench_step = b.step("bench", "Statistical benchmark suite over test_data (args after --: --filter, --save, --baseline, --samples)");
    bench_step.dependOn(&run_bench.step);
}

/// The test data loader and YAML reader of the tests and benchmarks (`tests/cases.zig`).
fn testCases(b: *std.Build, target: std.Build.ResolvedTarget, optimize: std.builtin.Optimize) *std.Build.Module {
    return b.createModule(.{
        .root_source_file = b.path("tests/cases.zig"),
        .target = target,
        .optimize = optimize,
    });
}
