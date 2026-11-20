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
    // The data of all scripts, written by `zig build gen-data` (from `bun run make-script-data`).
    mod.addAnonymousImport("lipi_data.json", .{ .root_source_file = b.path("data/lipi_data.json") });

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
    const gen_step = b.step("gen-data", "Generate src/generated/*.zig and data/lipi_data.json from data/ (--check: only check them)");
    gen_step.dependOn(&run_datagen.step);

    // ---- zig build test ----
    const test_step = b.step("test", "Run the unit tests and the test_data cases");
    const unit_tests = b.addTest(.{ .root_module = mod });
    const run_unit_tests = b.addRunArtifact(unit_tests);
    test_step.dependOn(&run_unit_tests.step);
    // only the unit tests (no Bun, no test data): `zig build test-unit --fuzz` fuzzes them
    const unit_step = b.step("test-unit", "Run the unit tests only (with --fuzz: fuzz them)");
    unit_step.dependOn(&run_unit_tests.step);

    // The test data (`test_data/`, `bun run gen:test-data` from the repo root) is YAML, which
    // Zig's std can not read: Bun converts it to JSON first.
    const test_data_json = testDataJson(b);
    const test_options = b.addOptions();
    test_options.addOptionPathDirectory("test_data_json", test_data_json);
    const data_tests = b.addTest(.{
        .name = "test_data",
        .root_module = b.createModule(.{
            .root_source_file = b.path("tests/test_data.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{
                .{ .name = "lipilekhika", .module = mod },
                .{ .name = "build_options", .module = test_options.createModule() },
            },
        }),
    });
    test_step.dependOn(&b.addRunArtifact(data_tests).step);

    // ---- zig build bench ----
    // Always optimized (ReleaseFast), whatever `-Doptimize` is.
    const bench_mod = b.addModule("lipilekhika_bench", .{
        .root_source_file = b.path("src/root.zig"),
        .target = target,
        .optimize = .ReleaseFast,
    });
    bench_mod.addAnonymousImport("lipi_data.json", .{ .root_source_file = b.path("data/lipi_data.json") });
    const bench_exe = b.addExecutable(.{
        .name = "bench",
        .root_module = b.createModule(.{
            .root_source_file = b.path("bench/suite.zig"),
            .target = target,
            .optimize = .ReleaseFast,
            .imports = &.{
                .{ .name = "lipilekhika", .module = bench_mod },
                .{ .name = "build_options", .module = test_options.createModule() },
            },
        }),
    });
    const run_bench = b.addRunArtifact(bench_exe);
    run_bench.setCwd(b.path("."));
    run_bench.has_side_effects = true;
    run_bench.addPassthruArgs();
    const bench_step = b.step("bench", "Statistical benchmark suite over test_data (args after --: --filter, --save, --baseline, --samples)");
    bench_step.dependOn(&run_bench.step);
}

/// `bun scripts/yaml_to_json.ts ../../test_data <dir>`: the test data as JSON.
fn testDataJson(b: *std.Build) std.Build.LazyPath {
    const run = b.addSystemCommand(&.{ "bun", "scripts/yaml_to_json.ts" });
    run.setCwd(b.path("."));
    run.addDirectoryArg(b.path("../../test_data"));
    // the YAML files are not tracked as inputs: convert them on every run (it takes ~0.1 s)
    run.has_side_effects = true;
    return run.addOutputDirectoryArg("test_data_json");
}
