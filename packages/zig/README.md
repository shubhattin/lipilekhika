# Lipi Lekhika — Zig

> A fast transliteration library for Indian Brahmic scripts in Zig

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

🌐 **[Website](https://lipilekhika.in)** • 📝 **[Repository](https://github.com/shubhattin/lipilekhika)** • ⚡ **[Performance](../../docs/PERFORMANCE.md)**

> [!NOTE]
> The Zig package is **in development**. It passes the full shared `test_data` corpus that every Lipi Lekhika package is tested on, but its API may still change before the first release (`zig-lib@v0.1.0`), and it has no page on the documentation site yet. This README is its documentation for now.

---

## ✨ Features

- 🔄 **Bidirectional Transliteration** — Supports all the modern Indian scripts, along with the standard romanization schemes such as IAST, ITRANS, SLP1 and Harvard-Kyoto ([script guide](https://lipilekhika.in/reference/script_guide/))
- ⌨️ **Realtime Typing** — Stateful context for key-by-key input
- 🎯 **Customizable Options** — Fine-tune transliteration and typing behaviour
- ⚡ **Fast** — about 490 MB/s on one thread and 30 ns per typed key, [the fastest of the Lipi Lekhika packages](../../docs/PERFORMANCE.md)
- 📦 **Small, Embedded Script Data** — 15 KB for all scripts, each decoded into static storage on its first use: no heap allocations for it, nothing to load at runtime. A minimal program is 75 KB
- 🧠 **Explicit Memory** — Every function that allocates takes the allocator; tested for leaks, use-after-free, double free and out-of-memory recovery
- 🕸️ **WebAssembly** — A 48 KB (21 KB gzipped) `wasm32-freestanding` build with a 3 KB JS loader (see [WebAssembly](#-webassembly))

Requires **Zig 0.17.1** (the `minimum_zig_version` of [`build.zig.zon`](build.zig.zon)).

## 📥 Installation

Zig has no central package registry: `zig fetch` downloads a package straight from a URL and records its hash in your `build.zig.zon`. Each release of this package attaches a tarball of `packages/zig` to its [GitHub release](https://github.com/shubhattin/lipilekhika/releases), with `build.zig.zon` at the root of the archive:

```sh
zig fetch --save=lipilekhika https://github.com/shubhattin/lipilekhika/releases/download/zig-lib%40v0.1.0/lipilekhika-zig-v0.1.0.tar.gz
```

(Replace `0.1.0` with the version you want.) A tarball of the whole repository, or `git+https://github.com/shubhattin/lipilekhika`, does **not** work: the package lives in a subdirectory and Zig looks for `build.zig.zon` at the root.

**Before the first release**, use a local checkout as a path dependency in your `build.zig.zon`:

```zig
.dependencies = .{
    .lipilekhika = .{ .path = "../lipilekhika/packages/zig" },
},
```

Then add the module to your build in `build.zig`:

```zig
const lipilekhika = b.dependency("lipilekhika", .{ .target = target, .optimize = optimize });
exe.root_module.addImport("lipilekhika", lipilekhika.module("lipilekhika"));
```

## 🚀 Quick Start

### Basic Transliteration

```zig
const std = @import("std");
const lipi = @import("lipilekhika");

test "transliterate" {
    const gpa = std.testing.allocator;

    const out = try lipi.transliterate(gpa, "namaskAraH", .normal, .devanagari, null);
    defer gpa.free(out); // the caller owns the result
    try std.testing.expectEqualStrings("नमस्कारः", out);

    // a script name, a language (`Hindi`) or an alias (`dev`, `tel`), ignoring case
    const telugu = lipi.Script.fromName("tel").?;
    const te = try lipi.transliterate(gpa, out, .devanagari, telugu, null);
    defer gpa.free(te);
    try std.testing.expectEqualStrings("నమస్కారః", te);
}
```

### Many Calls: `Transliterator`

A `Transliterator` keeps its buffer between calls. The text it returns is borrowed from it, valid until its next call (copy it to keep it):

```zig
var t = lipi.Transliterator.init(gpa);
defer t.deinit();
for (words) |word| {
    const out = try t.transliterate(word, .normal, .devanagari, null);
    try writer.writeAll(out);
}
```

### Custom Options

```zig
var options: lipi.CustomOptions = .{};
options.all_to_normal_replace_avagraha_with_a = true;
// or by its key: try lipi.custom_options.setByKey(&options, "all_to_normal:replace_avagraha_with_a", true);
const out = try lipi.transliterate(gpa, text, .devanagari, .normal, options);
defer gpa.free(out);

// the options that apply to a script pair
for (lipi.getAllOptions(.devanagari, .normal).slice()) |key| { ... }
```

### Typing Context

```zig
var ctx = lipi.TypingContext.init(gpa, .devanagari, .{});
defer ctx.deinit();

const diff = try ctx.takeKeyInputChar('n');
// delete `diff.to_delete_chars_count` characters before the cursor, then insert `diff.diff_add_text`
// (borrowed from `ctx`, valid until its next call)
```

`lipi.emulateTyping(gpa, "namaste", .devanagari, .{})` types a whole string key by key and returns the result (owned by the caller).

## 📚 API

- `transliterate(gpa, text, from, to, options)` — returns memory the caller owns
- `Transliterator` (`init`, `transliterate`, `deinit`) — reuses its buffer, returns borrowed text
- `transliterateUtf16`, `TransliteratorUtf16` — the same for UTF-16 text (`[]const u16`), which is not converted
- `Script` (an enum), `scripts.fromName(name)` / `Script.fromName`, `scripts.name(script)`
- `CustomOptions`, `custom_options.setByKey` / `getByKey`, `getAllOptions(from, to)`
- `TypingContext` (`init`, `takeKeyInput`, `takeKeyInputChar`, `takeKeyInputCharAt` with the time of the key for the automatic clearing, `takeKeyInputCharUtf16` for UTF-16 apps, `clearContext`, `deinit`, …), `TypingContextOptions`, `TypingDiff`
- `emulateTyping(gpa, text, script, options)`
- `getSchwaStatusForScript(script)`, `preloadScriptData()`

Errors: invalid UTF-8 input gives `error.InvalidUtf8` (nothing is read past the end of broken text), an invalid codepoint key `error.InvalidCodepoint`, plus `error.OutOfMemory`. An error leaves things as they were: a `Transliterator` is usable after one, and a `TypingContext` is in the state before the key.

## 🕸️ WebAssembly

`zig build wasm` writes `zig-out/wasm/lipilekhika-small.wasm` (`ReleaseSmall`) and `lipilekhika-fast.wasm` (`ReleaseFast`): a minimal C ABI ([`wasm/exports.zig`](wasm/exports.zig)) on the UTF-16 engine, loaded by [`wasm/lipi.mjs`](wasm/lipi.mjs). It is not published to npm; see [docs/PERFORMANCE.md](../../docs/PERFORMANCE.md) for how it compares with the Rust WebAssembly build of [`lipilekhika/wasm`](https://lipilekhika.in/getting-started/wasm).

## ⚡ Performance

See [docs/PERFORMANCE.md](../../docs/PERFORMANCE.md) for the numbers next to Rust, Go, JS and the bindings, and how the engine works.

## 🛠️ Development

See the [Zig section of CONTRIBUTING.md](../../CONTRIBUTING.md#zig-package-packageszig) for the tests, the memory-safety suite, fuzzing, benchmarks and the release.

## 📄 License

MIT — see [LICENCE](LICENCE).
