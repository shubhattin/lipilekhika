# Performance & Architecture Notes

Benchmarks, latency distributions (`p75` / `p99`), memory, load time and package sizes, and how the engines work, for Lipi Lekhika's four independent core engines (**Rust**, **Zig**, **Go**, **JavaScript/TypeScript**) and the Rust-backed bindings (**Python**, **WASM**, **N-API**, **Kotlin**, **Dart**).

> **Benchmark machine:** Intel Core i5-12450H (12 threads, up to 4.40 GHz, x86_64 Linux)  
> **Corpus:** Shared [`test_data`](./../test_data) suite: **9,778** transliteration cases (~2.41 MB UTF-8 input, median 228 B/case), **4,010** `Normal → others` key-by-key typing cases (~539k keystrokes), and **83** targeted typing cases.  
> **How to reproduce:** See [CONTRIBUTING.md#benchmarks](../CONTRIBUTING.md#benchmarks).  
> **Measuring small differences:** Rust timings move by up to ~3% with code layout alone (where the linker happens to place the hot loops), so confirm a gap of a few percent with cycle counts on a fixed workload (`perf stat -e cycles:u`), and compare more than one build.  
> **Zig rows:** measured later than the others, in alternating rounds with Rust. In that session Rust took `5.45 ms` (transliteration), `22.8 ms` (typing), `58 µs` (typing cases) and `1.34 ms` (10 threads), not quite the values listed for it below: compare Zig with these.

---

## 1. Summary

### Transliteration (one pass over 9,778 cases, 2.41 MB)

All rows are standard release builds. The shipped N-API and Python binaries are built with LLVM PGO, which makes them another 4–5% faster on transliteration and 6–9% on typing (see [Section 6](#6-llvm-pgo--what-we-tested-and-skipped)).

| Implementation | Time | Throughput | Notes |
|---|---:|---:|---|
| **Rust (10 threads)** | **1.4 ms** | ~1.7 GB/s | Criterion mean |
| **Zig (10 threads)** | **1.5 ms** | ~1.7 GB/s | `zig build bench` mean |
| **Go (10 goroutines)** | **2.6 ms** | ~930 MB/s | `testing.B` avg |
| **Zig (1 thread, reuse)** | **4.7 ms** | ~510 MB/s | `Transliterator`, one output buffer for all texts |
| **Zig (1 thread)** | **4.9 ms** | ~490 MB/s | `ReleaseFast`, mean of 60 passes |
| **Rust (1 thread)** | **5.2 ms** | ~460 MB/s | Criterion mean |
| **WASM, Bun** *(Zig)* | **6.7 ms** | ~360 MB/s | `wasm_compare.mjs` avg, calls the module directly ³ |
| **WASM, Node.js** *(Zig)* | **6.9 ms** | ~345 MB/s | `wasm_compare.mjs` avg, calls the module directly ³ |
| **N-API, Node.js** *(Rust)* | **7.2 ms** | ~335 MB/s | mitata avg |
| **Kotlin** *(Rust/JNI, JVM)* | **7.6 ms** | ~315 MB/s | JUnit avg (10 passes, min `7.1 ms`) |
| **Go (1 thread)** | **8.8 ms** | ~275 MB/s | `testing.B` avg, 5.25 MB / 10.7k allocs |
| **Python** *(Rust/PyO3)* | **9.0 ms** | ~270 MB/s | pytest-benchmark mean |
| **Dart** *(Rust/FFI, Dart VM)* | **9.8 ms** | ~245 MB/s | Avg of 20 passes after the first, min `9.3 ms` |
| **WASM, Node.js** *(Rust)* | **10.1 ms** | ~240 MB/s | mitata avg |
| **N-API, Bun** *(Rust)* | **10.2 ms** | ~235 MB/s | mitata avg |
| **WASM, Bun** *(Rust)* | **11.5 ms** | ~210 MB/s | mitata avg |
| **JavaScript, Bun** | **13.9 ms** | ~173 MB/s | mitata avg |
| **JavaScript, Node.js** | **14.7 ms** | ~164 MB/s | mitata avg |

³ Without the public API of the npm package around it. Measured the same way the Rust WASM takes `8.1 ms` on Bun and `8.6 ms` on Node.js, see [Zig and Rust WebAssembly](#zig-and-rust-webassembly).

### Key-by-Key Typing (4,010 `Normal` cases, ~539k keystrokes)

| Implementation | Time | Notes |
|---|---:|---|
| **Zig** | **16.4 ms** | `ReleaseFast` mean (~30 ns/keystroke) |
| **Rust** | **21.6 ms** | Criterion mean (~40 ns/keystroke) |
| **Go** | **51.3 ms** | `testing.B` avg |
| **Kotlin** *(Rust/JNI, JVM)* | **81.8 ms** | JUnit avg (10 passes, min `77.7 ms`) |
| **N-API, Node.js** *(Rust)* | **86.9 ms** | mitata avg |
| **Dart** *(Rust/FFI, Dart VM)* | **90.0 ms** | Avg of 20 passes after the first, min `86.9 ms` |
| **Python** *(Rust/PyO3)* | **117.3 ms** | pytest-benchmark mean |
| **JavaScript, Node.js** | **123.8 ms** | mitata avg |
| **N-API, Bun** *(Rust)* | **156.2 ms** | mitata avg |
| **JavaScript, Bun** | **157.1 ms** | mitata avg |

**Which JS engine to use:** pure JS is synchronous, has nothing to load and is the smallest, so it is the default choice, and at 165–175 MB/s fast enough for almost everything. For more, N-API is the fastest on Node.js (about 2× JS on transliteration, 1.4× on typing). WASM is about 1.5× JS on Node.js, and 1.2× on Bun and in browsers, where the strings are copied in a slower way (no `Buffer`).

---

## 2. Latency Distributions (`min`, `avg`, `p75`, `p99`) & Memory

### Transliteration (`transliteration_all_cases`, 9,778 cases)

| Runtime / Suite | Avg | Min | p75 | p99 | Memory / Allocs per pass |
|---|---:|---:|---:|---:|---|
| Zig, `Transliterator` (60 passes) | 4.70 ms | 4.47 ms | 4.66 ms | 5.52 ms | 26 allocs (the buffer, and the rules of custom options) |
| Zig (60 passes) | 4.84 ms | 4.64 ms | 4.90 ms | 5.25 ms | 9,801 allocs (1 output/call, with its exact length) |
| Rust (Criterion) | 5.21 ms | 5.21 ms *(CI lo)* | — | 5.22 ms *(CI hi)* | ~1 output `String`/call |
| N-API, Node.js (mitata) | 7.23 ms | — | 7.22 ms | — | |
| Kotlin, JVM/JNI (JUnit, 10 passes) | 7.63 ms | 7.05 ms | — | — | Stack-buffered UTF-16 JNI |
| Go (`testing.B`) | 8.84 ms | 8.82 ms | — | 8.85 ms *(max)* | 5.25 MB, 10,705 allocs |
| Python (pytest-benchmark) | 8.97 ms | 8.85 ms | 8.93 ms *(med)* | — | |
| Dart VM (20 passes, before [#265](https://github.com/shubhattin/lipilekhika/pull/265)) | 9.76 ms | 9.34 ms | — | — | First pass (JIT) `22 ms` |
| WASM, Node.js (mitata) | 10.1 ms | — | 10.10 ms | — | |
| N-API, Bun (mitata) | 10.2 ms | — | 10.48 ms | — | |
| WASM, Bun (mitata) | 11.5 ms | — | 11.69 ms | — | |
| JS, Bun (mitata) | 13.9 ms | — | 14.07 ms | — | |
| JS, Node.js (mitata) | 14.7 ms | — | 14.85 ms | — | |

### Typing (`typing_emulation_normal_to_others` & `typing_cases`)

| Runtime / Suite | `normal_to_others` Avg (p75 / p99) | `typing_cases` Avg (p75 / p99) | Memory / Allocs (`normal_to_others`) |
|---|---|---|---|
| Zig (60 passes) | 16.4 ms *(16.4 / 16.8 ms, min 16.2 ms)* | 39.5 µs *(39 / 41 µs)* | 4,010 allocs (1/text, the context is on the stack) |
| Rust (Criterion) | 21.6 ms *(21.5–21.6 ms CI)* | 48.7 µs | Checkpointed resume, reused output buffer |
| Go (`testing.B`) | 51.3 ms *(51.2–51.5 ms)* | 132 µs | 8.35 MB, 422k allocs |
| Kotlin, JVM/JNI (JUnit) | 81.8 ms *(min 77.7 ms)* | — | Whole diff in one `jlong` |
| N-API, Node.js (mitata) | 86.9 ms *(p75 85.6 ms)* | 293 µs *(p75 272 µs)* | |
| Dart VM (20 passes, before #265) | 90.0 ms *(min 86.9 ms)* | — | Whole diff in one `int` |
| Python (pytest-benchmark) | 117.3 ms *(med 117.3 ms, min 117.1 ms)* | 241 µs | |
| JS, Node.js (mitata) | 123.8 ms *(p75 122.2 ms)* | 260 µs *(p75 252 µs)* | |
| N-API, Bun (mitata) | 156.2 ms *(p75 158.6 ms)* | 403 µs *(p75 401 µs)* | |
| JS, Bun (mitata) | 157.1 ms *(p75 159.7 ms)* | 293 µs *(p75 298 µs)* | |

---

## 3. Per-Category Breakdown

The corpus by workload: the best pass of 60–100 per category, standard release builds. (The best pass, not the average of the tables above, which also have the garbage collection of a longer run.) *`Other`: Normal, Romanized, IAST, ITRANS, Harvard-Kyoto, SLP1.*

| Category | Cases (UTF-8) | Zig | Rust | Go | JS Node | JS Bun | WASM Node | N-API Node |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Brahmic → Brahmic** | 3,946 (1,279 KB) | 1.48 ms (864 MB/s) | **1.44 ms** (888 MB/s) | 2.10 ms | 3.79 ms | 3.30 ms | 3.13 ms | 2.20 ms |
| **Other → Brahmic** | 3,601 (508 KB) | **1.70 ms** (299 MB/s) | 2.51 ms (202 MB/s) | 3.43 ms | 5.39 ms | 4.87 ms | 4.52 ms | 3.22 ms |
| **Brahmic → Other** | 1,526 (494 KB) | **0.56 ms** (882 MB/s) | 0.70 ms (706 MB/s) | 1.03 ms | 2.16 ms | 1.78 ms | 1.52 ms | 1.03 ms |
| **Other → Other** | 226 (31 KB) | **0.10 ms** (316 MB/s) | 0.12 ms (250 MB/s) | 0.23 ms | 0.26 ms | 0.24 ms | 0.21 ms | 0.15 ms |
| **Tamil-Extended** *(from or to)* | 448 (100 KB) | 0.50 ms (201 MB/s) | **0.47 ms** (211 MB/s) | 0.85 ms | 1.08 ms | 0.98 ms | 0.81 ms | 0.61 ms |
| **Custom options** | 31 (0.8 KB) | **0.015 ms** (53 MB/s) | 0.04 ms (20 MB/s) | 0.06 ms | 0.16 ms | 0.17 ms | 0.04 ms | 0.05 ms |

- **Zig is furthest ahead from the romanizations** (`Other → Brahmic`, −32%): what is written after a consonant is in its table with the halant or as the mAtrA, where Rust puts the two together (see [What Zig Does Differently](#what-zig-does-differently)).
- **WASM is ahead of pure JS in every category**, it does not convert the texts to UTF-8 and back. The same calls take 1.3–1.5× as long as through N-API, which also copies both strings.
- **Tamil-Extended is not a slow case**, although a sign written after a superscript is moved in front of it.

---

## 4. Load Time, Memory & Package Size

### Rust (and every binding built on it)

The script data is `script_data.txt` (15 KB of compact text, the encoding of the JS package: the characters of a script are offsets in its block, the shared typing maps have only what differs from their parent). A script is decoded and its lookup tables are built on its first use ([`decode.rs`](../packages/rust/src/script_data/decode.rs)), a few KB each that are never freed.

| Native, cold process | |
|---|---:|
| First call (`namaste`, Normal → Devanagari) | ~0.1 ms, 124 heap allocations (23 KB) |
| A further script, the first time | ~0.03 ms |
| The typing keys of a script, the first time | ~0.06 ms |
| Live heap after using every script as source, target and for typing | 430 KB |

Until [#265](https://github.com/shubhattin/lipilekhika/pull/265) it was `lipi_data.bin`, 84 KB with every table in the layout the engine uses, read in place. That made a further script free (1 µs) and the first call no faster (the file was validated as a whole), for 70 KB more in the binary and about 3,500 lines of code to write, validate and read the format in Rust, Go and the generator.

### Zig

The same `script_data.txt` (`@embedFile`) and decoding, but into **static storage** of exactly the size that all scripts need (a test checks it). So the script data takes no heap allocation and decoding can not fail, and only the memory of the scripts that are used is ever touched. The custom options are decoded when compiling.

| Native, cold process | |
|---|---:|
| First call (`namaste`, Normal → Devanagari) | ~0.08 ms, 1 heap allocation (the result) |
| A further script, the first time | ~0.03 ms |
| The typing keys of a script, the first time | ~0.04 ms |
| Everything (`preloadScriptData`) | ~0.8 ms |
| Static memory with every script used | ~490 KB (not in the file) |

### WASM

The same data and decoder. In Node.js: instantiate ~0.7–1.3 ms, first call ~1.8 ms, a further script ~0.06 ms.

### Go and JS

- **Go** embeds the same `script_data.txt` (`//go:embed`) and decodes a script on its first use, like Rust: first call ~0.2 ms, a further script ~0.03 ms, the typing keys of a script ~0.1 ms, each once.
- **JS** embeds the data of all scripts in a compact encoded form (`16 KB`, `6.2 KB` gzipped) and builds the tables of a script on its first use:
  - **Heap of all 24 scripts and typing maps, built:** ~1.8 MB in Node.js (scripts are only built when used).
  - **First call (Node.js):** ~1.8 ms, a further script ~0.3 ms, all 24 scripts ~4 ms.
  - **Why not pre-serialize in JS too?** Shipping the tables would grow the npm bundle by several times. The tables are cheap to compute from L1-resident data in microseconds.

### Package Size

Gzip is `gzip -9`, brotli `brotli -q 11`, the WASM built by `packages/js/wasm/gen_wasm.sh` (with `wasm-opt -O3`).

| Artifact | Raw | Gzip | Brotli |
|---|---:|---:|---:|
| `script_data.txt` (embedded in Rust, Zig & Go builds) | **15 KB** | **6 KB** | **5 KB** |
| **WASM** (`lipilekhika.wasm`) | **60 KB** | **27 KB** | **23 KB** |
| ↳ code section | 42 KB | | |
| ↳ data section (mostly `script_data.txt`) | 18 KB | | |
| **Zig WASM, small** (`lipilekhika-small.wasm`, `zig build wasm`) | **48 KB** | **21 KB** | **18 KB** |
| **Zig WASM, fast** (`lipilekhika-fast.wasm`) | 67 KB | 27 KB | 23 KB |
| WASM as base64 in the npm package (`bind-*.js`) | **81 KB** | **37 KB** | **32 KB** |
| **UMD bundle** (`lipilekhika.umd.js`, with the data of all scripts) | **44 KB** | **17 KB** | **15 KB** |
| ↳ JS script data (24 scripts + 7 shared typing maps) | 16 KB | 6 KB | 5 KB |
| N-API `.node` (linux-x64, stripped) | **752 KB** | **309 KB** | 256 KB |
| npm package (with one native binary) | **1.3 MB** unpacked | **514 KB** tarball | |
| Python extension `.so` (linux-x64, stripped, without PGO) | 777 KB | | |
| **Native Zig binary** (stripped, minimal program: `ReleaseFast` / `ReleaseSmall`) | **75 KB** / **50 KB** | | |
| Native Rust binary (stripped, minimal program) | 372 KB | | |
| Native Go binary (stripped, minimal program) | **1.74 MB** | | |

- **What keeps the WASM small:** the compact script data, `no_std` with a 1 KB allocator and a panic handler that traps (no formatting), and one entry that takes numbers (the texts go through two buffers). It is compiled with `opt-level = 2` + `wasm-opt -O3`, and inlines less than the default of that level (`inline-threshold=100` in `gen_wasm.sh`: 7 KB smaller at the same speed). `"z"` is 51 KB (24 KB gzipped) and about 9% slower on V8 and JavaScriptCore.
- **Prefer the `.wasm` file to the base64 copy where you can.** It is 27 KB gzipped instead of 37 KB, cached on its own and compiled while it downloads. `lipilekhika/wasm` picks it automatically in browsers, Workers and Edge (see the WASM docs).

### Zig and Rust WebAssembly

Both are a UTF-16 engine with one entry that takes numbers, and were called in the same way (`Buffer` copies into and out of the linear memory, [`wasm_compare.mjs`](../packages/zig/bench/wasm_compare.mjs)). The outputs are the same on all 9,778 cases.

| Build | `.wasm` | Gzip | JS glue | Node.js avg (med) | Bun avg (med) | Linear memory |
|---|---:|---:|---:|---:|---:|---:|
| Rust (`lipilekhika.wasm`, with `wasm-opt -O3`) | 60 KB | 27 KB | 5.0 KB | 8.55 ms (8.39) | 8.13 ms (8.06) | 1,472 KB |
| **Zig `small`** (`ReleaseSmall`) | **48 KB** | **21 KB** | 3.0 KB | 7.59 ms (7.51) | 7.07 ms (6.98) | **1,024 KB** |
| **Zig `fast`** (`ReleaseFast`) | 67 KB | 27 KB | 3.0 KB | **6.94 ms** (6.81) | **6.66 ms** (6.55) | **1,024 KB** |

`small` is 20% smaller than the Rust one and still 11–13% faster, `fast` 18–19% faster at the same download size. The Zig builds are as `zig build wasm` writes them, `wasm-opt -O3` would take another 3–4 KB off. The npm package (`lipilekhika/wasm`) ships the Rust one.

---

## 5. How the Engine Works Under the Hood

The four engines have the same design and the same files ([`engine.rs`](../packages/rust/src/transliterate/engine.rs), [`engine.zig`](../packages/zig/src/transliterate/engine.zig), [`engine.go`](../packages/go/lipilekhika/internal/transliterate/engine.go), [`transliterate.ts`](../packages/js/src/transliteration/transliterate.ts)). The input is read once, from the start to the end, by two functions:

- **The general step** reads the text at a position, whatever it is: the longest text of the map there (`matcher`), or the character itself. It has every rule: typing, custom options, Tamil-Extended, the preserved characters.
- **The loop of the usual characters** reads the ones that are written as one krama, until something is left to the step. Tests check for random texts of every script pair (and the whole corpus) that both give the same.

What makes them fast (in brackets what each gave when it was added):

0. **Action table of the usual characters** *(transliteration in about half the time)*  
   Most of a text is characters that are read on their own and written as one krama. Whether that is so for a character depends on its lookup, the map entry it starts, the kind of its krama and the character after it. All of it is one `u32` per character of the script (`usual_chars.rs`, `usual_chars.ts`, `usual_chars.go`): the krama to write, the two characters that could continue it to a longer text, and flags (takes the halant / inherent vowel of the one before, is a vyanjana, is a vowel key, is copied, needs the general step). The loop loads that number, checks the next character against it and writes the krama. A longer text (`kh`, `Sh`) is followed in the map from there. Everything the table can not say goes to the general step, which is always right.
1. **Combined single-lookup `CharIndexTable`** *(~15–20%)*  
   80–97% of Brahmic characters are not keys of Step 1 (the text to krama map) and are read in Step 2 (the krama texts). One `u16` lookup table encodes the copied characters, the entries of Step 1 and the kramas of Step 2 together, so a character takes one lookup instead of three. ASCII and the block of the script are arrays, the few other characters are searched.
2. **A map that is followed character by character** *(~15–20%)*  
   Every entry has the characters that continue it to a longer one (**99.93%** of the time only 1 or 2), so there are no substrings and hash-map lookups for multi-character tokens (`kh`, `Sh`, `kSha`, `RRi`, …).
3. **Kramas as they are written** *(~5–10%)*  
   The start of the text (8 units), its length and the mAtrA of a svara are in one record per krama: one cache line to read, no pointer chasing or string comparisons.
4. **The context in one number**  
   What is written for an item depends on the last 3 items: their kind and whether they are a nuqta. They are a byte each in one 32-bit integer, which a new item shifts.

### What Zig Does Differently

The Zig engine is a port of the Rust one, with the same step and the same rules. Its loop and tables go further (all in [`usual_chars.zig`](../packages/zig/src/script_data/usual_chars.zig), [`encoding.zig`](../packages/zig/src/transliterate/encoding.zig) and [`engine.zig`](../packages/zig/src/transliterate/engine.zig)). The times are the whole corpus, from `7.4 ms` for the plain port to `4.9 ms`:

- **Every krama twice** *(with the next one: `6.0 → 5.5 ms`, `Other → Brahmic` −28%)*: on its own, and as it is written after a consonant (the halant or inherent vowel and the text together, or the mAtrA of a vowel). The state of the loop is which half of the table is read, so the joiner needs no store, no length and no branch, and one loop does all directions. ASCII characters that are copied are kramas too.
- **Classes of continuing characters:** each character that can continue a text has a bit, in the action of the character itself. One `test` of an action and the next one tells that it is not slow, not a digit that is kept and not the start of a longer text. At most 9 such characters are in a script (21 in ITRANS, some of which share a bit).
- **Validation for free:** the input of Zig is not known to be valid UTF-8. The comparison that finds the characters of the script's block also covers the bits that make them valid, and everything else is checked by the step when it is read.
- **Branches on the kind of a character** *(`6.7 → 6.5 ms`)*: without one the next load waits for the length of the character before. A wrong guess at the end of a word costs less than that.
- **Typing: no stalls on its own writes** *(`22 → 17 ms`)*: a checkpoint is one `u64` instead of three fields. The next key read those with one wider load, which has to wait until the separate stores are in the cache. That wait was a quarter of the time of a key.

### Output Without Branches (Rust, Zig, Go) and Without Ropes (JS)

- **Rust, Zig and Go:** in the loop the output is a pointer and a length in registers (a `&mut String` that is passed to a call has to live in memory). Room for the texts of a character is there at its start, each text is then one 8-byte store (16 bytes in UTF-16), of which only the length of the text is kept. A halant or inherent vowel that depends on the item before is always stored, only the length added for it depends on the condition: branch misses in Rust went down to 40% of what they were.
- **JS:** the units are written to one `Uint16Array` that every call reuses, made into a string once at the end (`Buffer.toString('utf16le')` in Node.js / Bun / Deno, `TextDecoder`, or `String.fromCharCode` for short texts). `out += piece` makes a rope node per piece, and the engine walks all of them when the string is first read.
- **JS, what V8 needs to keep the loop in registers:** the constants of the loop are literals or locals (a module variable that the bundler did not inline is a memory load, and makes the values computed with it tagged), and the array is a `const` of the loop, which grows outside of it.
- **JS, what V8 needs to check an array only once:** in a loop it checks the type of a typed array and loads its address and length on every use, unless the array was used before the loop. The loop has few arrays (a longer text of the map has an item in the same table as the characters, a krama is one number of two units), and each is read once before it. That is 5–13% of the time on Node.js.
- **JS, the kinds of strings of V8:** a string can be flat, a slice or a concatenation, of one or two bytes per unit, and `text.charCodeAt` is no longer inlined where it saw more than four of them. The loop takes the function from a literal (`''.charCodeAt.call(text, i)`), which was 25% of the time for texts that are slices of a file.

### UTF-8 and UTF-16 From One Source (Rust, Zig)

The strings of JavaScript, Java and Dart are UTF-16. Converting a text to UTF-8 for the engine and the result back took longer than transliterating it. The Rust engine is generic over an `Encoding` (`encoding.rs`): how a character is read, and what a krama text looks like. `transliterate` is the UTF-8 copy of them, `transliterate_utf16` the UTF-16 one, and a program only contains the ones it calls. The WASM, N-API, Python, Kotlin and Dart bindings all use UTF-16. Zig does the same with a `comptime` type ([`encoding.zig`](../packages/zig/src/transliterate/encoding.zig)), for `transliterateUtf16` and its WebAssembly build.

### Incremental Typing

Typing used to transliterate the whole pending word again on every key, so a word of `n` keys cost `O(n²)`. The typing context now saves two checkpoints `(input position, output length, context)`, before the last token and after it, so each key costs about the same whatever the word length: it resumes after the last token, or before it if the key can continue it (the map tells that: `h` after `k`). The diff against the previous output compares 8 bytes at a time in Rust (`u64` XOR + `trailing_zeros`), and `emulate_typing` borrows the added text instead of allocating a `String` per key. This took Rust typing from `57.3 ms` to `25.6 ms` (**−55%**), and every binding with it (Kotlin `154 → 119 ms`, Python `168 → 136 ms`, N-API Node `166 → 143 ms`). It was a large part of `344 → 148 ms` in JS and of `132 → 53 ms` in Go. Tests check every key of the corpus and of random texts against a full re-transliteration, including option changes mid-word.

### Language-Specific Wins (and What Didn't Port)

| Technique | Rust | Zig | Go | JS / TS | Why |
|---|:---:|:---:|:---:|:---:|---|
| Action table of the usual characters | ✅ | ✅ | ✅ | ✅ | Portable. Rust and Go read three bytes as one number, a mask checks that they are a character of the script's block |
| Combined `CharIndexTable` + inline primary block | ✅ | ✅ | ✅ | ✅ | Portable (`[u16; 128]` / `[128]uint16` / `Uint16Array`) |
| Checkpointed incremental typing | ✅ | ✅ | ✅ | ✅ | Portable, see [Incremental Typing](#incremental-typing) (the diff compares 8 bytes at a time in Rust) |
| UTF-16 engine | ✅ | ✅ | N/A | (always) | For the bindings, see [above](#utf-8-and-utf-16-from-one-source-rust-zig). Go strings are UTF-8 |
| Following a text of several characters in the loop | ✅ | ✅ | ✅ *(with a joiner)* | ✅ | The Go loop without a joiner (`Brahmic → Brahmic`) got 10% slower with it |
| Krama texts written with one 8-byte store | ✅ | ✅ | ✅ | ❌ | Rust and Go write through a pointer (`unsafe`) into room made before; a JS typed array has no store of 4 units |
| Zero-copy `unsafe.String` on unshared output buffer | N/A | N/A | ✅ | N/A | Matches Go stdlib `strings.Builder.String()`, halving one-shot allocations (-84% bytes) |
| Synchronous cached-script lookup (skip `Promise.all`) | N/A | N/A | N/A | ✅ | Eliminates per-call `Promise.all` array + microtask hops on cached scripts |
| Kramas with their joiner, continuation classes | ❌ | ✅ | ❌ | ❌ | See [What Zig Does Differently](#what-zig-does-differently), not tried in the others yet |
| Script data in static storage, no heap | ❌ | ✅ | ❌ | ❌ | Its size is known from the data |

### FFI & Binding Layer

The Rust core takes only ~5.2 ms on the whole corpus (`0.53 µs` per text) and `40 ns` per key, so what a binding adds matters as much as the engine: it is still 2 ms (N-API on Node.js) to 4 ms (Python, Dart) of a pass, and most of the time of a key. Every binding works with the UTF-16 texts of the engine:

- **N-API (`lipilekhika/node`):** Passes integer script IDs instead of script strings, reads and writes the UTF-16 of the JS strings through a stack buffer (`napi_get_value_string_utf16`, `napi_create_string_utf16`, or `…_latin1` for an ASCII result) and batches array inputs in one native call (`transliterateManyById`). A typing key is a `u32` code point. The native side writes its diff (what to delete, and the added text, up to 8 units) to one `Uint32Array` shared by all contexts, and JS makes the string: that is faster than `napi_create_string`. A context is a number, not a class instance: unwrapping an instance (`napi_unwrap`) took longer than the key.
- **WASM (`lipilekhika/wasm`):** One entry point that takes four numbers (length, script IDs, options). The two texts are UTF-16 buffers in the linear memory. In Node.js, Bun and Deno a `Buffer` over the memory copies the strings (`ucs2Write`, `ucs2Slice`), browsers write the units in a loop and read the result with a `TextDecoder('utf-16le')`. No string conversion of `wasm-bindgen` is used, an array is a call per item.
- **Python (PyO3):** Reads a `str` with `PyUnicode_AsUCS4` and makes the result with `PyUnicode_DecodeUTF16` (both in the stable ABI; `61` instead of `274 ns` for a usual result with the UTF-8 decoder). The input keeps no cached UTF-8 copy. Fast-paths `None`/empty options without constructing a `HashMap`, skips `allow_threads` GIL detach/reattach for short texts, returns a frozen `TypingDiff` reusing an interned empty string, and passes single-char typing keys directly to the engine.
- **Kotlin (JVM/JNI):** Resolves script names to integer IDs in a cached ASCII-lowercase map on the JVM side and copies the UTF-16 of Java strings through a stack buffer (`GetStringRegion`, `NewString`). A typing key returns one `jlong` with the whole diff (up to two units of text, its length, what to delete, the context length), Kotlin makes the `String` from it; longer texts take a second call.
- **Dart (`dart:ffi`):** A plain transliteration and the keys of a typing context are C functions called with `dart:ffi` (leaf calls, UTF-16 buffers of the isolate, a typing diff in one number like in Kotlin). `flutter_rust_bridge` serializes the arguments and results of each call to a message in UTF-8, which took about 10× as long as the transliteration or key itself. It still has the rest of the API (custom options, script lists, typing data).

---

## 6. LLVM PGO & What We Tested and Skipped

### LLVM Profile-Guided Optimization (PGO)

Shipped native **N-API** (`release_js.yml`, all 9 targets) and **Python** (`release_python.yml`, all wheel targets) release binaries are compiled with IR-level LLVM PGO (`-Cprofile-generate` → `llvm-profdata merge` → `-Cprofile-use`), trained on the shared corpus. Measured back-to-back on P-core 0 (`taskset -c 0`, `./scripts/bench-pgo.sh`), before [#265](https://github.com/shubhattin/lipilekhika/pull/265):

| Target | Workload | Standard release (`lto`, `cgu=1`) | LLVM PGO | Gain | Shipped in release? |
|---|---|---:|---:|---:|---|
| **Rust core** *(Criterion)* | Transliteration | 5.35 ms | **5.10 ms** | **−5%** | No *(user's `cargo build`)* |
| **Rust core** *(Criterion)* | Typing (`Normal`) | 20.56 ms | **18.25 ms** | **−11%** | No *(user's `cargo build`)* |
| **N-API, Node.js** *(mitata)* | Transliteration | 7.25 ms | **6.96 ms** | **−4%** | **Yes** (`release_js.yml`) |
| **N-API, Node.js** *(mitata)* | Typing (`Normal`) | 89.8 ms | **84.6 ms** | **−6%** | **Yes** (`release_js.yml`) |
| **Python (PyO3)** *(pytest-bench)* | Transliteration | 8.99 ms | **8.59 ms** | **−4.5%** | **Yes** (`release_python.yml`) |
| **Python (PyO3)** *(pytest-bench)* | Typing (`Normal`) | 120.9 ms | **110.4 ms** | **−8.7%** | **Yes** (`release_python.yml`) |
| **WASM** *(Node, `wasm-opt -O3`, measured at #249)* | Transliteration | **21.34 ms** *(med)* | 21.74 ms *(med)* | +1.9% *(+6 KB raw / +1.5 KB gz)* | **Skipped** |

The middle one of 3 alternating rounds. Pinned to one core, Node.js has its garbage collector on the same core: these rows are not comparable with the tables above.

### Intentionally Skipped

- **PGO for WebAssembly:** Cross-target PGO grew `lipilekhika.wasm` by +6 KB raw / +1.5 KB gzip (`369.5 → 375.4 KB`, `98.0 → 99.5 KB`) and slightly slowed median runtime in V8 TurboFan: WASM's structured control flow cannot use hardware block-placement layout the way native x86_64/arm64 binaries do, while aggressive PGO inlining bloated hot functions.
- **Explicit SIMD (SWAR / SSE2 `movemask`):** Prototyped and benchmarked across 5 variants on the full corpus. Every SIMD cursor variant was **6.5–9% slower** end-to-end: Indic text is 3-byte UTF-8 (so ASCII probes fail on almost every block), 87% of skip/digit characters stand alone, and 99.93% of trie checks have ≤2 targets (nothing to vectorize).
- **Python:** a free list for `TypingDiff` objects, a cache of the diff strings, and `PyUnicode_DecodeUTF32` for the scripts outside the BMP: no measurable gain, or a slower usual case.
- **JS: reading the input from a typed array** (`Buffer` / `TextEncoder`) instead of `charCodeAt`: faster on Node.js only for strings which V8 does not have as one piece (slices, concatenations), no gain for the others and on Bun, about 6% slower in browsers. (The same after the loop got faster.)
- **Rust: one check for the kramas longer than 8 bytes and the superscripts** in the loop: UTF-8 2–4% faster, UTF-16 (all bindings) 2% slower. `-C target-cpu=native` changes nothing.
- **WASM SIMD** (`+simd128`, a krama is one 16 byte store): 2% faster on V8, 3% slower on JavaScriptCore, 2 KB more.

---

## 7. History

| Milestone | Rust (translit) | JS Node (translit) | N-API Node (translit) | Key change |
|---|---:|---:|---:|---|
| Initial Rust port | ~439 ms | ~740 ms | — | Line-by-line port of original binary-search JS engine |
| HashMap + `Vec<char>` | ~155 ms | ~460 ms | — | O(1) hash lookups instead of binary search |
| Fewer allocs + `no_std` | ~51 ms | ~340 ms | — | Removed heap churn, `no_std` + `alloc` (`-12 ms`) |
| Dense char tables + buffer reuse | ~25.3 ms | ~198.3 ms | ~54 ms | `CharIndexTable`, scratch buffers, split core modules |
| Streaming fast paths + compact trie ([#247](https://github.com/shubhattin/lipilekhika/pull/247)) | 11.9 ms | 47.2 ms | 36.1 ms | Combined char tables, 2-slot inline trie, flat metadata, packed 3-byte context, zero-cursor streaming loops |
| Zero-copy script data ([#248](https://github.com/shubhattin/lipilekhika/pull/248)) | 11.7 ms | 47.2 ms | 36.4 ms | Rust reads `lipi_data.bin` in place: first call ~2.4 → ~0.1 ms, 24,960 → 5 allocs, WASM gzip 108 → 96 KB |
| Binding FFI fast paths + LLVM PGO ([#249](https://github.com/shubhattin/lipilekhika/pull/249)) | 11.9 ms *(11.3 PGO)* | 40.4 ms | **17.5 ms** | N-API UTF-16/Latin-1 & codepoint typing (2.08× translit, 1.97× typing), WASM scratch buffer + `-O3` (`35 → 26 ms`), Kotlin JNI UTF-16/script-ID (`18.8 ms`), PyO3 & LLVM PGO release builds |
| Checkpointed typing + `Other → Other` path ([#252](https://github.com/shubhattin/lipilekhika/pull/252)) | **11.2 ms** *(10.9 PGO)* | 40.4 ms | 17.6 ms | Rust typing `57.3 → 25.6 ms` (2.2×, `O(1)` work per key), Brahmic-first char lookup, `0xE0` UTF-8 fast path, `Other → Other` streaming loop; ideas brought over from the Zig port |
| Compact `lipi_data.bin` v4 + WASM/Go size pass ([#255](https://github.com/shubhattin/lipilekhika/pull/255)) | **11.2 ms** | 40.9 ms | 17.6 ms | `lipi_data.bin` `231 → 84 KB` (−64%), WASM `370 → 192 KB` raw / `96 → 76 KB` gz, Go migrated from `.gob` to `lipi_data.bin` (cold start ~16× faster, −93% heap, −22% binary size), compact JS schema (`62 KB` total, tarball `928 → 809 KB`), `preloadAllScriptData()` |
| Action tables, smaller WASM and JS bundle | **5.6 ms** *(5.5 PGO)* | **18.1 ms** | **12.0 ms** | One number per character for the usual loops, output in registers (Rust) / one reused UTF-16 array (JS), checkpointed typing in JS (`344 → 148 ms`), Tamil-Extended as a fast path target, WASM `192 → 67 KB` raw / `76 → 31 KB` gz and `26 → 16 ms`, UMD bundle `23.0 → 19.5 KB` gz |
| UTF-16 engine, direct calls in the bindings, Go fast paths ([#264](https://github.com/shubhattin/lipilekhika/pull/264)) | **5.4 ms** *(5.1 PGO)* | 18.0 ms | **7.3 ms** *(7.0 PGO)* | No UTF-8 conversion for UTF-16 languages: N-API `12.2 → 7.3 ms`, WASM `16.4 → 10.1 ms`, Kotlin `12.6 → 7.9 ms`, Python `10.9 → 9.4 ms`. Dart calls C functions instead of `flutter_rust_bridge` (`38 → 9.8 ms`, typing `773 → 90 ms`), N-API typing `140 → 84 ms`. Go got the action tables and checkpoints: `24.1 → 8.6 ms`, typing `132 → 53 ms` |
| One engine instead of two, one data format ([#265](https://github.com/shubhattin/lipilekhika/pull/265)) | **5.2 ms** | **15.9 ms** | **7.2 ms** | The core in 6.6k lines instead of 14.2k (Rust, Go, JS), at the same speed: the generic path and the fast paths are one engine (a step and a loop), `script_data.txt` replaces `lipi_data.bin`. Typing resumes after the last token (JS `142 → 124 ms`), UMD bundle `51 → 44 KB`, N-API binary `877 → 756 KB` |
| Leaner JS loop, smaller WASM ([#270](https://github.com/shubhattin/lipilekhika/pull/270)) | **5.2 ms** | **14.7 ms** | **7.2 ms** | V8 checks the arrays of the JS loop once instead of per character, with fewer tables (`Brahmic → Brahmic` −13%). WASM `70 → 60 KB` raw / `31 → 27 KB` gz: less inlining, UTF-16 characters read without the iterators of `core` (Tamil-Extended also 17% faster in the UTF-16 engine) |
| Zig caught up with the v2 engine | 5.2 ms | 14.7 ms | 7.2 ms | The Zig package (until then on `lipi_data.bin` and separate fast paths) has the engine and data of Rust: `11.7 → 4.9 ms`, typing `25.8 → 16.4 ms`, its WASM `347 → 48 KB` (`small`) and `20.5 → 6.9 ms` (`fast`, Node.js), the core in 3.4k lines instead of 4.6k |

*(Earlier corpus had 8,879 cases vs 9,778 today after adding IAST/ITRANS/HK/SLP1.)*
