//! A small statistical benchmark harness (like criterion): warm-up, timed samples, statistics,
//! allocations per iteration, and the change against a saved run.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;

pub const Config = struct {
    /// warm-up time before the samples
    warmup_ns: u64 = 1 * std.time.ns_per_s,
    /// number of timed samples (one iteration each)
    samples: usize = 30,
};

pub const Result = struct {
    name: []const u8,
    samples: usize,
    mean_ns: f64,
    median_ns: f64,
    min_ns: f64,
    p75_ns: f64 = 0,
    p95_ns: f64,
    p99_ns: f64 = 0,
    stddev_ns: f64,
    allocs: u64,
    alloc_bytes: u64,
};

/// Counts the allocations made through it (not thread safe: count single-threaded workloads).
pub const CountingAllocator = struct {
    child: Allocator,
    allocs: u64 = 0,
    bytes: u64 = 0,

    pub fn allocator(c: *CountingAllocator) Allocator {
        return .{ .ptr = c, .vtable = &.{ .alloc = alloc, .resize = resize, .remap = remap, .free = free } };
    }
    fn alloc(ctx: *anyopaque, len: usize, alignment: std.mem.Alignment, ret_addr: usize) ?[*]u8 {
        const c: *CountingAllocator = @ptrCast(@alignCast(ctx));
        c.allocs += 1;
        c.bytes += len;
        return c.child.rawAlloc(len, alignment, ret_addr);
    }
    fn resize(ctx: *anyopaque, memory: []u8, alignment: std.mem.Alignment, new_len: usize, ret_addr: usize) bool {
        const c: *CountingAllocator = @ptrCast(@alignCast(ctx));
        return c.child.rawResize(memory, alignment, new_len, ret_addr);
    }
    fn remap(ctx: *anyopaque, memory: []u8, alignment: std.mem.Alignment, new_len: usize, ret_addr: usize) ?[*]u8 {
        const c: *CountingAllocator = @ptrCast(@alignCast(ctx));
        const p = c.child.rawRemap(memory, alignment, new_len, ret_addr);
        if (p != null and p.? != memory.ptr) {
            c.allocs += 1;
            c.bytes += new_len;
        }
        return p;
    }
    fn free(ctx: *anyopaque, memory: []u8, alignment: std.mem.Alignment, ret_addr: usize) void {
        const c: *CountingAllocator = @ptrCast(@alignCast(ctx));
        c.child.rawFree(memory, alignment, ret_addr);
    }
};

fn now(io: Io) i96 {
    return Io.Timestamp.now(io, .awake).nanoseconds;
}

/// Benchmarks `func(gpa, args)`: `gpa` is `std.heap.smp_allocator` for the timed runs, and a
/// counting allocator for one extra run that counts the allocations (when `count_allocs`).
pub fn bench(
    io: Io,
    arena: Allocator,
    config: Config,
    name: []const u8,
    count_allocs: bool,
    func: anytype,
    args: anytype,
) !Result {
    const gpa = std.heap.smp_allocator;
    // warm-up
    const warm_start = now(io);
    var warm_iters: usize = 0;
    // at least 3 runs (exactly 3 with no warm-up time: a fixed amount of work)
    while (warm_iters < 3 or now(io) - warm_start < config.warmup_ns) : (warm_iters += 1) {
        try @call(.auto, func, .{gpa} ++ args);
    }

    const times = try arena.alloc(f64, config.samples);
    for (times) |*t| {
        const start = now(io);
        try @call(.auto, func, .{gpa} ++ args);
        t.* = @floatFromInt(now(io) - start);
    }
    std.mem.sort(f64, times, {}, std.sort.asc(f64));

    var sum: f64 = 0;
    for (times) |t| sum += t;
    const mean = sum / @as(f64, @floatFromInt(times.len));
    var sq: f64 = 0;
    for (times) |t| sq += (t - mean) * (t - mean);

    var counting: CountingAllocator = .{ .child = gpa };
    if (count_allocs) try @call(.auto, func, .{counting.allocator()} ++ args);

    return .{
        .name = name,
        .samples = times.len,
        .mean_ns = mean,
        .median_ns = percentile(times, 0.5),
        .min_ns = times[0],
        .p75_ns = percentile(times, 0.75),
        .p95_ns = percentile(times, 0.95),
        .p99_ns = percentile(times, 0.99),
        .stddev_ns = @sqrt(sq / @as(f64, @floatFromInt(times.len))),
        .allocs = counting.allocs,
        .alloc_bytes = counting.bytes,
    };
}

fn percentile(sorted: []const f64, p: f64) f64 {
    const idx = p * @as(f64, @floatFromInt(sorted.len - 1));
    const lo: usize = @intFromFloat(@floor(idx));
    const hi: usize = @intFromFloat(@ceil(idx));
    const frac = idx - @floor(idx);
    return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

fn ms(ns: f64) f64 {
    return ns / std.time.ns_per_ms;
}

/// Prints the results, with the change of the median against `baseline` (same names).
pub fn report(w: *Io.Writer, results: []const Result, baseline: ?[]const Result) !void {
    try w.print("{s:<40} {s:>10} {s:>10} {s:>10} {s:>10} {s:>10} {s:>9} {s:>12} {s:>10}\n", .{ "benchmark", "median ms", "mean ms", "min ms", "p75 ms", "p99 ms", "± sd %", "allocs/iter", "change" });
    for (results) |r| {
        try w.print("{s:<40} {d:>10.3} {d:>10.3} {d:>10.3} {d:>10.3} {d:>10.3} {d:>9.1} ", .{ r.name, ms(r.median_ns), ms(r.mean_ns), ms(r.min_ns), ms(r.p75_ns), ms(r.p99_ns), 100 * r.stddev_ns / r.mean_ns });
        if (r.allocs == 0 and r.alloc_bytes == 0) try w.print("{s:>12} ", .{"-"}) else try w.print("{d:>12} ", .{r.allocs});
        const base: ?Result = if (baseline) |b| for (b) |x| {
            if (std.mem.eql(u8, x.name, r.name)) break x;
        } else null else null;
        if (base) |b| {
            const change = 100 * (r.median_ns - b.median_ns) / b.median_ns;
            var buf: [32]u8 = undefined;
            const text = try std.fmt.bufPrint(&buf, "{s}{d:.1}%", .{ if (change >= 0) "+" else "", change });
            try w.print("{s:>10}\n", .{text});
        } else try w.print("{s:>10}\n", .{"-"});
    }
}

pub fn save(io: Io, arena: Allocator, path: []const u8, results: []const Result) !void {
    var out: Io.Writer.Allocating = .init(arena);
    try std.json.Stringify.value(results, .{ .whitespace = .indent_2 }, &out.writer);
    if (std.fs.path.dirname(path)) |dir| try Io.Dir.cwd().createDirPath(io, dir);
    try Io.Dir.cwd().writeFile(io, .{ .sub_path = path, .data = out.written() });
}

pub fn load(io: Io, arena: Allocator, path: []const u8) ?[]const Result {
    const text = Io.Dir.cwd().readFileAlloc(io, path, arena, .limited(16 * 1024 * 1024)) catch return null;
    return std.json.parseFromSliceLeaky([]const Result, arena, text, .{}) catch null;
}
