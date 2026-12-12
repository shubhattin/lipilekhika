# Performance & Architecture Notes

Benchmarks, latency distributions (`p75` / `p99`), memory, load time and package sizes, and how the engines work, for Lipi Lekhika's four independent core engines (**Rust**, **Zig**, **Go**, **JavaScript/TypeScript**), the Rust-backed bindings (**Python**, **WASM**, **N-API**, **Kotlin**, **Dart**), and the **Zig WebAssembly** build.

> **Benchmark machine:** Intel Core i5-12450H (12 threads, up to 4.40 GHz, x86_64 Linux)  
> **Corpus:** Shared [`test_data`](./../test_data) suite: **9,778** transliteration cases (~2.41 MB UTF-8 input, median 228 B/case), **4,010** `Normal → others` key-by-key typing cases (~750k keystrokes), and **77** targeted typing cases.  
> **How to reproduce:** See [CONTRIBUTING.md#benchmarks](../CONTRIBUTING.md#benchmarks).  
> **Measuring small differences:** Rust timings move by up to ~3% with code layout alone (where the linker happens to place the hot loops), so confirm a gap of a few percent with cycle counts on a fixed workload (`perf stat -e cycles:u`), and compare more than one build.

---

## 1. Summary

### Transliteration (one pass over 9,778 cases, 2.41 MB)

Shipped package builds are shown (LLVM PGO for N-API and Python release binaries; standard release builds for Rust, Zig `ReleaseFast`, Go, Kotlin, WASM, and pure JS — see [Section 7](#7-llvm-pgo--what-we-tested-and-skipped) for Non-PGO vs PGO, and [Section 5](#5-rust-wasm-vs-zig-wasm) for the head-to-head WASM comparison).

| Implementation | Time | Throughput | Notes |
|---|---:|---:|---|
| **Rust (10 threads)** | **2.8 ms** | ~858 MB/s | Criterion mean |
| **Zig (10 threads)** | **3.1 ms** | ~778 MB/s | `zig build bench` mean (min `2.76 ms`; spawns 10 threads/pass) |
| **Go (10 goroutines)** | **6.3 ms** | ~382 MB/s | `testing.B` avg, 7.96 MB / 22.1k allocs |
| **Rust (1 thread)** | **11.2 ms** | ~215 MB/s | Criterion mean (`10.9 ms` with PGO) |
| **Zig (1 thread, reuse)** | **11.2 ms** | ~214 MB/s | `Transliterator` reused buffer (11 allocs total) |
| **Zig (1 thread)** | **11.5 ms** | ~210 MB/s | `ReleaseFast` one-shot mean (min `11.3 ms`, P-core 0) |
| **N-API, Node.js** *(Rust, PGO)* | **17.6 ms** | ~137 MB/s | mitata avg, 6.52 MB p75 |
| **Python** *(Rust/PyO3, PGO)* | **18.4 ms** | ~131 MB/s | pytest-benchmark mean |
| **Kotlin** *(Rust/JNI, JVM)* | **18.6 ms** | ~130 MB/s | JUnit avg (10 passes, min `17.7 ms`) |
| **WASM, Node.js** *(Zig, `ReleaseFast`)* | **20.5 ms** | ~118 MB/s | `wasm_compare.mjs` avg (`lipilekhika-fast.wasm`), 896 KB mem |
| **WASM, Bun** *(Zig, `ReleaseFast`)* | **20.7 ms** | ~116 MB/s | `wasm_compare.mjs` avg (`lipilekhika-fast.wasm`) |
| **N-API, Bun** *(Rust, PGO)* | **21.0 ms** | ~115 MB/s | mitata avg, 3.62 MB p75 |
| **Go (1 thread)** | **23.4 ms** | ~103 MB/s | 8.0 MB allocated per pass |
| **WASM, Node.js** *(Rust, `-O3`)* | **26.1 ms** | ~93 MB/s | mitata avg, 5.04 MB p75 (`23.8 ms` in direct `wasm_compare.mjs`) |
| **WASM, Bun** *(Rust, `-O3`)* | **27.3 ms** | ~88 MB/s | mitata avg, 5.19 MB p75 (`23.1 ms` in direct `wasm_compare.mjs`) |
| **JavaScript, Bun** | **39.3 ms** | ~61 MB/s | mitata avg, 4.70 MB p75 |
| **JavaScript, Node.js** | **40.4 ms** | ~60 MB/s | mitata avg, 1.73 MB p75 |

### Key-by-Key Typing (4,010 `Normal` cases, ~750k keystrokes)

| Implementation | Time | Notes |
|---|---:|---|
| **Zig** | **24.6 ms** | `ReleaseFast` mean (~33 ns/keystroke) |
| **Rust** | **25.6 ms** | Criterion mean (~34 ns/keystroke; `22.6 ms` with PGO) |
| **Kotlin** *(Rust/JNI, JVM)* | **118.8 ms** | JUnit avg (10 passes, min `111.2 ms`) |
| **Go** | **133.2 ms** | `testing.B` avg |
| **Python** *(Rust/PyO3, PGO)* | **136.3 ms** | pytest-benchmark mean |
| **N-API, Node.js** *(Rust, PGO)* | **142.7 ms** | mitata avg, **2.38×** faster than pure JS Node |
| **N-API, Bun** *(Rust, PGO)* | **172.0 ms** | mitata avg, **1.93×** faster than pure JS Bun |
| **JavaScript, Bun** | **332.1 ms** | mitata avg |
| **JavaScript, Node.js** | **338.9 ms** | mitata avg, 15.6 MB of GC allocations per pass |

*Dart (FFI) wraps the same Rust core (not measured in these tables). Rust and Zig were measured back to back on P-core 0 (`taskset -c 0`) for the single-thread rows: on transliteration they are within the ~3% that code layout alone moves (see the note at the top), Zig is ~4% faster on typing.*

---

## 2. Latency Distributions (`min`, `avg`, `p75`, `p99`) & Memory

### Transliteration (`transliteration_all_cases`, 9,778 cases)

| Runtime / Suite | Avg | Min | p75 | p99 | Memory / Allocs per pass |
|---|---:|---:|---:|---:|---|
| Rust (Criterion) | 11.19 ms | 11.17 ms *(CI lo)* | — | 11.21 ms *(CI hi)* | ~1 output `String`/call |
| Zig (`Transliterator` reuse, 30 samples) | 11.22 ms | 11.03 ms | 11.27 ms | 11.51 ms | 11 allocs total (reused buffer) |
| Zig (one-shot, 30 samples) | 11.49 ms | 11.30 ms | 11.58 ms | 11.80 ms | 10,235 allocs (stack-first, ~1 output slice/call) |
| N-API, Node.js (mitata, PGO) | 17.59 ms | 17.28 ms | 17.68 ms | 18.05 ms | 6.52 MB p75 |
| Python (pytest-benchmark, PGO) | 18.40 ms | 17.54 ms | 18.12–18.62 ms *(med)* | — | IQR 0.85–0.94 ms (~50 rounds) |
| Kotlin, JVM/JNI (JUnit, 10 passes) | 18.57 ms | 17.69 ms | — | — | Stack-buffered UTF-16 JNI |
| Zig WASM, Node.js (`wasm_compare.mjs`) | 20.49 ms | 20.02 ms | 20.45 ms | 22.32 ms | 896 KB linear memory |
| Zig WASM, Bun (`wasm_compare.mjs`) | 20.70 ms | 20.08 ms | 20.65 ms | 24.82 ms | 896 KB linear memory |
| N-API, Bun (mitata, PGO) | 21.04 ms | 20.32 ms | 21.41 ms | 22.02 ms | 3.62 MB p75 |
| Go (`testing.B`, 5 runs) | 23.43 ms | 23.16 ms | 23.58 ms | 23.78 ms *(max)* | 7.96 MB, 22,107 allocs |
| Rust WASM, Node.js (mitata, `-O3`) | 26.05 ms | 25.51 ms | 26.18 ms | 26.67 ms | 5.04 MB p75 (1,344 KB linear memory) |
| Rust WASM, Bun (mitata, `-O3`) | 27.33 ms | 26.32 ms | 27.52 ms | 28.69 ms | 5.19 MB p75 (1,344 KB linear memory) |
| JS, Bun (mitata) | 39.29 ms | 35.73 ms | 40.37 ms | 42.16 ms | 4.70 MB p75 |
| JS, Node.js (mitata) | 40.36 ms | 40.02 ms | 40.40 ms | 40.74 ms | 1.73 MB p75 |

### Typing (`typing_emulation_normal_to_others` & `typing_cases`)

| Runtime / Suite | `normal_to_others` Avg (p75 / p99) | `typing_cases` Avg (p75 / p99) | Memory / Allocs (`normal_to_others`) |
|---|---|---|---|
| Zig (`zig build bench`, 30 samples) | **24.62 ms** *(24.74 / 24.95 ms)* | **48.0 µs** *(48.0 / 50.0 µs)* | 4,010 allocs (1/case; stack-backed scratch) |
| Rust (Criterion) | 25.64 ms *(25.58–25.72 ms CI)* | 53.6 µs *(53.59–53.65 µs CI)* | Checkpointed resume, reused scratch buffer |
| Kotlin, JVM/JNI (JUnit) | 118.8 ms *(min 111.2 ms)* | — | Packed `jlong` counts + `jchar` input |
| Go (`testing.B`) | 133.2 ms *(133.5 / 133.9 ms)* | 219 µs *(219 / 220 µs)* | 24.2 MB, 1.54M allocs |
| Python (pytest-benchmark, PGO) | 136.3 ms *(med 135.0–137.2 ms, min 134.7 ms)* | 266 µs *(med 265 µs)* | IQR 0.40–2.76 ms |
| N-API, Node.js (mitata, PGO) | 142.7 ms *(142.1 / 143.5 ms)* | 437 µs *(397 µs / 2.60 ms)* | 5.15 MB p75 |
| N-API, Bun (mitata, PGO) | 172.0 ms *(174.0 / 175.0 ms)* | 473 µs *(477 / 796 µs)* | 12.39 MB p75 |
| JS, Bun (mitata) | 332.1 ms *(344.4 / 348.7 ms)* | 686 µs *(701 / 982 µs)* | 13.67 MB p75 |
| JS, Node.js (mitata) | 338.9 ms *(338.7 / 345.5 ms)* | 904 µs *(777 µs / 3.00 ms)* | 15.63 MB p75 |

---

## 3. Per-Category Breakdown

Breaking the 9,778-case corpus down by workload shows where each engine shines (15–20 warmed rounds per category; PGO builds for Python and N-API). *The Rust, Go, Python, JS, WASM and N-API columns were measured at [#249](https://github.com/shubhattin/lipilekhika/pull/249), before [#252](https://github.com/shubhattin/lipilekhika/pull/252) gave Rust the Brahmic-first char lookup and the `Other → Other` streaming path of the Zig engine (`Standard schemes` and the Brahmic input rows are faster in Rust now, about even with Zig overall: see [Section 1](#1-summary)).*

| Category | Cases (UTF-8) | Zig avg (`p75`/`p99`, MB/s) | Rust avg (`p75`/`p99`, MB/s) | Go avg (`p75`/`p99`) | Python PGO avg (`p75`/`p99`) | JS Node avg (`p75`/`p99`) | Rust WASM Node avg | N-API Node PGO avg |
|---|---:|---|---|---|---|---|---:|---:|
| **Brahmic → Brahmic** *(plain)* | 3,946 (1,249 KB) | **2.51 ms** (`2.51`/`2.61`, **487 MB/s**) | **2.94 ms** (`2.98`/`3.16`, 414 MB/s) | 5.70 ms (`6.13`/`8.48`) | **4.99 ms** (`5.02`/`5.34`) | 6.56 ms (`6.69`/`7.16`) | 8.55 ms | **5.20 ms** |
| **Other → Brahmic** *(plain)* | 3,584 (496 KB) | **4.89 ms** (`4.90`/`5.17`, **99 MB/s**) | **5.12 ms** (`5.16`/`5.27`, 95 MB/s) | 10.44 ms (`10.49`/`11.56`) | **7.32 ms** (`7.36`/`7.51`) | 11.57 ms (`11.71`/`11.80`) | 10.26 ms | **7.07 ms** |
| **Brahmic → Other** *(plain)* | 782 (250 KB) | **0.95 ms** (`0.96`/`0.96`, **256 MB/s**) | **1.02 ms** (`1.05`/`1.06`, 239 MB/s) | 1.75 ms (`1.76`/`2.41`) | **1.26 ms** (`1.27`/`1.29`) | 2.06 ms (`2.22`/`2.66`) | 2.00 ms | **1.38 ms** |
| **Standard schemes** *(IAST/ITRANS/HK/SLP1)* | 775 (234 KB) | **0.82 ms** (`0.82`/`0.84`, **279 MB/s**) | **0.90 ms** (`0.91`/`0.95`, 253 MB/s) | 1.64 ms (`1.67`/`2.30`) | **1.13 ms** (`1.15`/`1.19`) | 1.96 ms (`2.07`/`2.31`) | 1.85 ms | **1.25 ms** |
| **Custom options** *(generic path)* | 31 (0.8 KB) | **0.016 ms** (`0.02`/`0.02`, **49 MB/s**) | **0.02 ms** (`0.02`/`0.02`, 44 MB/s) | 0.05 ms (`0.05`/`0.06`) | **0.02 ms** (`0.02`/`0.02`) | 0.28 ms (`0.34`/`0.46`) | 0.14 ms | **0.05 ms** |
| **Tamil-Extended** *(generic path)* | 448 (98 KB) | 1.32 ms (`1.33`/`1.34`, 72 MB/s) | **1.04 ms** (`1.05`/`1.07`, **92 MB/s**) | 2.78 ms (`3.12`/`3.76`) | **1.31 ms** (`1.32`/`1.33`) | 8.52 ms (`8.75`/`9.26`) | 1.88 ms | **1.33 ms** |

**Key takeaways from the per-category numbers:**
- **Zig hits 487 MB/s single-threaded** on Brahmic → Brahmic (`2.51 ms` for 1.25 MB across 3,946 calls). Against the Rust of #249 it was ahead in 5 of the 6 categories, mostly from its Brahmic-first char lookup and its `Other → Other` streaming path (`Standard schemes` `0.82 ms` vs `0.90 ms`); #252 brought both to Rust. Rust keeps the edge on `Tamil-Extended` (`1.04 ms` vs `1.32 ms`), where Zig keeps the generic cursor helpers out of line to keep its WASM code small.
- **N-API Node (PGO) now beats pure JS in every single category** — including `Brahmic → Brahmic` (`5.20 ms` vs `6.56 ms`, down from `13.78 ms` before the UTF-16/Latin-1 N-API fast path) — and is **6.4× faster** than pure JS on `Tamil-Extended` (`1.33 ms` vs `8.52 ms`).
- **Pure JS still edges out WASM on `Brahmic → Brahmic`** (`6.56 ms` vs `8.55 ms`) because JS operates directly on V8 UTF-16 strings without WASM linear-memory UTF-8 encoding/decoding, while WASM beats pure JS in every other category (**4.5× faster** on `Tamil-Extended`).

---

## 4. Load Time, Memory & Package Size

### Rust and Zig (zero-copy `lipi_data.bin`)

Both the Rust and Zig cores read the exact same byte-for-byte [`lipi_data.bin`](../lipi_script_data/src/lipi_data_bin.ts) **in place** (each package embeds its own committed copy: `packages/rust/src/generated/lipi_data.bin` and `packages/zig/src/generated/lipi_data.bin`). `lipi_data.bin` holds every lookup table in the layout the engines use: combined char tables, compact trie entries, hash tables, krama metadata and custom option rules. It is embedded 8-byte aligned and validated once on first use, so nothing is decoded and nothing is built per script.

| All 24 scripts | Rust | Zig |
|---|---:|---:|
| Heap allocations on the first call (`namaste`, Normal → Devanagari) | 5 (17 KB) | **1 (18 B)** *(output slice only; **0** for script data)* |
| Live heap after loading every script | 19 KB | **0 B** *(static `LipiData` struct)* |
| First call, native (cold process, includes validating the whole file) | ~0.10 ms | ~0.12 ms |
| WASM linear memory after every script pair | 1,344 KB | **896 KB** |

The validation checks the header, section bounds, UTF-8, enum bytes, every index and every hash table. Both engines' unchecked reads rely on it.

### Go and JS

Go and JS build their derived tables **once per script on first load** and cache them for the lifetime of the process:

- **Total added RAM (all 24 scripts loaded):** ~216 KB in Go, ~158 KB in JS (or ~12–15 KB for a typical 2-script pair in JS, since scripts load lazily on demand).
- **One-time init cost (all 24 scripts):** ~8 ms in Go, ~20 ms in JS (~0.8 ms/script).
- **Why not pre-serialize there too?** Shipping the tables would grow the npm bundle by several times. The tables are cheap to compute from L1-resident data in microseconds, and each language keeps its own in-memory layout (JS's SoA TypedArrays). Go's embedded `.gob` files are decoded once, so they cannot be read in place either.

### Package Size

Gzip is `gzip -9`, brotli `brotli -q 11`, the WASM built by `packages/js/wasm/gen_wasm.sh` (with `wasm-opt -O3`).

| Artifact | Raw | Gzip | Brotli |
|---|---:|---:|---:|
| `lipi_data.bin` (embedded in every Rust & Zig build) | 231 KB | 36 KB | 25 KB |
| **Zig WASM** (`lipilekhika-fast.wasm`, `zig build wasm`) | **347 KB** | **84 KB** | **60 KB** |
| ↳ code section | 112 KB | 42 KB | |
| ↳ data section (mostly `lipi_data.bin`) | 234 KB | 41 KB | |
| **Zig WASM** (`lipilekhika-fast.wasm` + `wasm-opt -O3`) | **332 KB** | 85 KB | 61 KB |
| **Rust WASM** (`lipilekhika_wasm_bg.wasm`, `wasm-opt -O3`) | 365 KB | 97 KB | 74 KB |
| ↳ code section | 129 KB | 51 KB | |
| ↳ data section (mostly `lipi_data.bin`) | 235 KB | 45 KB | |
| Rust WASM as base64 in the npm package (`bind-*.js`) | 493 KB | 128 KB | 102 KB |
| npm package (tarball / unpacked) | 3.5 MB unpacked | 928 KB tarball | |
| N-API `.node` (linux-x64, stripped, PGO) | 1,014 KB | 411 KB | |
| Python extension `.so` (linux-x64, stripped, PGO) | 1,023 KB | | |
| Native binary (stripped, minimal program) — Zig / Rust | **602 KB** / 649 KB | | |

- **The data compresses far better than the code.** The 240 KB data section is mostly sparse 128-slot `u16` blocks and fixed-size records and gzips about 5:1. The machine code gzips about 2.5:1. Prebuilt tables cost raw bytes, but little download.
- **Prefer the `.wasm` file to the base64 copy where you can.** It is 97 KB gzipped instead of 128 KB, cached on its own and compiled while it downloads. `lipilekhika/wasm` picks it automatically in browsers, Workers and Edge (see the WASM docs).

---

## 5. Rust WASM vs Zig WASM

Both WebAssembly builds embed the exact same 231 KB `lipi_data.bin`, use a reusable linear-memory input scratch buffer (`TextEncoder.encodeInto` → single WASM call → read output ptr from linear memory → `TextDecoder.decode`), and produce **100% identical output on all 9,778 test cases** (`0 of 9,778 differ`). Measured side-by-side with [`packages/zig/bench/wasm_compare.mjs`](../packages/zig/bench/wasm_compare.mjs) (5 fresh loads for startup, 5 warm-up + 25 timed passes over all 9,778 cases = 2,356.4 KB UTF-8):

### Binary & Download Size

| Build | `.wasm` raw | Gzip (`-9`) | Brotli (`-q 11`) | Code section (gz) | Data section (gz) | JS glue raw (br) | Total transfer (br) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Zig `lipilekhika-fast.wasm`** *(plain `zig build wasm`)* | 347.2 KB | **83.9 KB** | **60.4 KB** | 112.3 KB (42.2 KB) | 234.4 KB (40.8 KB) | **3.0 KB (1.1 KB)** | **61.5 KB** |
| **Zig `lipilekhika-fast.wasm` + `wasm-opt -O3`** | **331.8 KB** | 85.2 KB | 61.2 KB | **101.1 KB (40.7 KB)** | **230.3 KB (43.7 KB)** | **3.0 KB (1.1 KB)** | 62.3 KB |
| **Zig `lipilekhika-small.wasm`** *(`ReleaseSmall`)* | 345.9 KB | **83.7 KB** | 60.5 KB | 110.9 KB (42.1 KB) | 234.5 KB (40.8 KB) | **3.0 KB (1.1 KB)** | 61.6 KB |
| **Rust (`wasm-bindgen` + `wasm-opt -O3`)** | 365.4 KB | 97.3 KB | 74.1 KB | 128.6 KB (50.5 KB) | 234.9 KB (45.3 KB) | 14.6 KB (3.1 KB) | 77.2 KB |

### Startup, Throughput & Linear Memory

| Runtime & Build | Compile | Instantiate | 1st call | Full pass avg | Median | Min | p75 / p99 | Throughput | Peak memory |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|
| **Node.js v26** — Zig `fast` | **0.06 ms** | 0.13 ms | **0.16 ms** | **20.49 ms** | **20.38 ms** | **20.02 ms** | `20.45` / `22.32 ms` | **112.3 MiB/s** | **896 KB** |
| **Node.js v26** — Zig `small` | **0.06 ms** | **0.11 ms** | 0.22 ms | 28.18 ms | 28.15 ms | 27.57 ms | `28.58` / `29.03 ms` | 81.7 MiB/s | **896 KB** |
| **Node.js v26** — Rust `-O3` | 0.09 ms | 0.75 ms | 0.17 ms | 23.78 ms | 23.64 ms | 23.37 ms | `23.77` / `25.41 ms` | 96.8 MiB/s | 1,344 KB |
| **Bun 1.4.5** — Zig `fast` | 0.63 ms | 0.91 ms | **1.37 ms** | **20.70 ms** | **20.46 ms** | **20.08 ms** | `20.65` / `24.82 ms` | **111.2 MiB/s** | **896 KB** |
| **Bun 1.4.5** — Zig `small` | **0.49 ms** | **0.69 ms** | 1.39 ms | 27.89 ms | 27.72 ms | 27.25 ms | `28.13` / `29.51 ms` | 82.5 MiB/s | **896 KB** |
| **Bun 1.4.5** — Rust `-O3` | 1.74 ms | 1.34 ms | 1.30 ms | 23.10 ms | 23.00 ms | 22.51 ms | `23.16` / `24.29 ms` | 99.6 MiB/s | 1,344 KB |

**Why Zig WASM wins on size, memory, startup, and speed — and the tradeoffs:**
- **−20% smaller total brotli download (`61.5 KB` vs `77.2 KB`):** Zig compiles a bare `wasm32-freestanding` C ABI (`exports.zig`, 0 imports) with a hand-written 3.0 KB JS loader (`wasm/lipi.mjs`), avoiding `wasm-bindgen`'s import/table/externref glue (14.6 KB JS + extra WASM stubs) and `serde`/JS-object option deserialization (Zig passes options as a single `u32` bitmask).
- **Skip `ReleaseSmall` and skip `wasm-opt` for brotli:** Plain `lipilekhika-fast.wasm` is practically identical in size to `lipilekhika-small.wasm` (`60.4 KB` vs `60.5 KB` brotli) while being **27% faster** (`20.5 ms` vs `28.2 ms`). Running `wasm-opt -O3` trims 15 KB raw (`347 → 332 KB`) with no clear speed change, but splits the contiguous `lipi_data.bin` data segment into active chunks that compress ~1 KB *worse* under gzip/brotli (`60.4 → 61.2 KB`).
- **−33% less linear memory (`896 KB` vs `1,344 KB`) & faster instantiation (`0.13 ms` vs `0.75 ms` in Node):** Zig uses a 64 KB stack (`wasm.stack_size = 64 * 1024`), zero heap allocations for `lipi_data.bin`, and zero JS-glue imports during instantiation.
- **~10–14% faster throughput (`20.5 ms` vs `23.8 ms` Node; `20.7 ms` vs `23.1 ms` Bun):** Since #252 the Rust core runs the same fast paths as Zig (and natively the two are about even), so most of the remaining gap is the call path: a fixed C-ABI scratch buffer and a `u32` option bitmask in Zig against `wasm-bindgen`'s generated glue in Rust.
- **Where Rust WASM (`packages/js/wasm`) still leads:** The shipped `lipilekhika/wasm` package wraps Rust with full TypeScript declarations, batch array transliteration (`transliterate_many_*`), Cloudflare Workers/bundler/base64 entrypoints, and automatic `to_well_formed` surrogate handling; Zig's WASM build is a lightweight C-ABI building block for transliteration.

---

## 6. How the Engine Works Under the Hood

Five shared algorithmic & data-layout techniques power Rust, Zig, Go, and JS alike (the share of the gain each gave when it was added in brackets):

1. **Zero-cursor streaming fast paths** *(~55–65%)*  
   Over 95% of calls have no custom rules, aren't Tamil-Extended, and don't use Sinhala conjunct-enabling ZWJ. Mode-specialized streaming loops (`Brahmic → Brahmic`, `Other → Brahmic` [one-shot & typing], `Brahmic → Other`, and in Rust and Zig also `Other → Other` [one-shot & typing]) scan input directly without pre-building a cursor table, piece-offset array, or per-call context object. Differential parity tests in every engine verify they match the generic cursor path identically.
2. **Combined single-lookup `CharIndexTable` + inline primary Unicode block** *(~15–20%)*  
   80–97% of Brahmic characters are not keys of Step 1 (`text_to_krama_map`) and are read in Step 2 (`krama_text_arr`). One `u16` lookup table encodes skip chars, Step 1 map starts and Step 2 direct krama indices together, so a character takes one lookup instead of three. The script's most-populated 128-codepoint block is looked at first (no block-search loop on the hot path).
3. **Inline 2-slot `CompactTrie`** *(~15–20%)*  
   Across all 24 scripts, **99.93%** of multi-character transition checks have only 1 or 2 possible next characters. Storing two inline `(char, target_index)` pairs plus an overflow table eliminates substring slicing and hash-map lookups on every step of multi-char tokens (`kh`, `Sh`, `kSha`, `RRi`, …).
4. **Flat `KramaMeta` & `ListMeta`** *(~5–10%)*  
   Flattens `krama_text_arr → list_ref → list → type / mAtrA_krama_ref` plus halant/nuqta checks into dense per-krama integer arrays and bitflags — no pointer chasing or string comparisons on the hot path.
5. **Packed 3-byte shift-register `PrevContext`**  
   Context tracking only ever inspects the last 3 items' `ListKind` (3 bits) and whether an item was a nuqta (1 bit). Packing the entire 3-slot window into a single 32-bit integer (`(state << 8) & 0x00FFFFFF | tag`) keeps it in one CPU register.

### Incremental Typing (Zig and Rust)

Typing used to transliterate the whole pending word again on every key, so a word of `n` keys cost `O(n²)`. The `TypingContext` of Zig (first) and Rust (since [#252](https://github.com/shubhattin/lipilekhika/pull/252)) saves a checkpoint `(input position, output length, PrevContext)` just before the last token that a later key can still change, and resumes from it, so each key costs about the same whatever the word length. The diff against the previous output compares 8 bytes at a time (`u64` XOR + count trailing zeros), and `emulateTyping` / `emulate_typing` borrow the added text instead of allocating per key. This took Rust typing from `57.3 ms` to `25.6 ms` (**−55%**), and every binding with it (Kotlin `154 → 119 ms`, Python `168 → 136 ms`, N-API Node `166 → 143 ms`). In both engines a test checks every key of the corpus against a full re-transliteration, including option changes mid-word.

### Language-Specific Wins (and What Didn't Port)

| Technique | Rust | Zig | Go | JS / TS | Why |
|---|:---:|:---:|:---:|:---:|---|
| Combined `CharIndexTable` + inline primary block | ✅ | ✅ | ✅ | ✅ | Portable (`[u16; 128]` / `[128]uint16` / `Uint16Array`); Rust and Zig look in the primary block first on Brahmic inputs (1 branch for 85–95% of chars) |
| Inline 2-slot `CompactTrie` | ✅ (24 B AoS) | ✅ (24 B AoS, `*const`) | ✅ (24 B AoS) | ✅ (SoA TypedArrays) | Zig keeps `*const CompactMapEntry` pointers to avoid 24-byte copies; JS uses SoA TypedArrays for zero GC scanning |
| Flat `KramaMeta` + 3-byte shift-register context | ✅ | ✅ | ✅ | ✅ | Portable across all 4 |
| Zero-cursor streaming fast paths (`B→B`, `O→B`, `B→O`) | ✅ (+ **`O→O`**) | ✅ (+ **`O→O`**) | ✅ | ✅ | Rust and Zig add a 4th `Other → Other` streaming fast path (IAST/ITRANS/HK/SLP1 and `TypingToOther`) |
| Script data read in place (`lipi_data.bin`, no decoding) | ✅ (19 KB heap) | ✅ (**0 B heap**) | ❌ | ❌ | Rust and Zig validate and cast the exact same 8-byte-aligned `lipi_data.bin` in place; Zig stores `LipiData` in static storage with zero heap allocations |
| Padded `krama_text_blob` + 8-byte unaligned `u64` copy | ✅ | ✅ | ❌ | ❌ | Unaligned `u64` copy into register-resident output cursor; Go/JS append slices/strings safely |
| `0xE0` Brahmic 3-byte UTF-8 fast path | ✅ | ✅ | ❌ | ❌ | U+0800–U+0FFF (Devanagari to Sinhala) all start with `0xE0`: one branch decodes them (Zig also validates them inline in 2 masks) |
| Stack-first `FastOut` (register-resident output cursor) | ❌ | ✅ | ❌ | ❌ | Zig writes one-shot outputs ≤4 KB straight onto the stack (0 intermediate heap allocs); tried in Rust, it slowed typing 3–6% |
| `O(1)` incremental checkpointed typing + 8-byte XOR diff | ✅ | ✅ | ❌ | ❌ | See [Incremental Typing](#incremental-typing-zig-and-rust) |
| `decode_utf8_unchecked` | ✅ | ✅ *(typing)* | ❌ | ❌ | Rust `&str` guarantees valid UTF-8; Zig validates UTF-8 on public entrypoints and uses unchecked decoding inside `TypingContext`'s already-validated buffer |
| `Cow::Borrowed` skip-copy on output replace rules | ✅ | ✅ | N/A | N/A | Both return the original slice untouched when no rule matches |
| Zero-copy `unsafe.String` on unshared output buffer | N/A | N/A | ✅ | N/A | Matches Go stdlib `strings.Builder.String()`, halving one-shot allocations (-84% bytes) |
| Synchronous cached-script lookup (skip `Promise.all`) | N/A | N/A | N/A | ✅ | Eliminates per-call `Promise.all` array + microtask hops on cached scripts |

### FFI & Binding Layer

Because the Rust core takes only ~11 ms on the whole corpus, binding overhead used to account for 50–70% of runtime in N-API, WASM, Kotlin, and Python. Each binding eliminates per-call string marshalling and allocations in its own way:

- **N-API (`lipilekhika/node`):** Passes integer script IDs instead of script strings, decodes JS strings via stack-buffered `napi_get_value_string_utf16` + Rust UTF-16→UTF-8 (bypassing V8's slower scalar `napi_get_value_string_utf8`), returns outputs via `napi_create_string_latin1` (ASCII) / stack-buffered `napi_create_string_utf16` (non-ASCII), batches array inputs in one native call (`transliterateManyById`), and sends typing keystrokes as a single `u32` code point writing counts into a reused `Uint32Array(2)`.
- **WASM (`lipilekhika/wasm`):** Passes integer script IDs and encodes plain inputs directly into a reused linear-memory scratch buffer (`TextEncoder.encodeInto` → `wasm_transliterate_buf` → `TextDecoder.decode`), cutting per-pass GC allocations by ~4.8× (`23.7 → 5.0 MB` p75) and compiled with `wasm-opt -O3`.
- **Python (PyO3):** Fast-paths `None`/empty options without constructing a `HashMap`, skips `allow_threads` GIL detach/reattach below 2,048 bytes, returns a frozen `TypingDiff` reusing an interned empty string, and passes single-char typing keys directly to `take_key_input_char`.
- **Kotlin (JVM/JNI):** Resolves script names to integer IDs in a cached ASCII-lowercase map on the JVM side, reads/writes Java UTF-16 strings through stack-buffered `GetStringRegion` + Rust UTF-16 transcoding (handling lone surrogates natively), and packs typing counts into a single `jlong` return.

---

## 7. LLVM PGO & What We Tested and Skipped

### LLVM Profile-Guided Optimization (PGO)

Shipped native **N-API** (`release_js.yml`, all 9 targets) and **Python** (`release_python.yml`, all wheel targets) release binaries are compiled with IR-level LLVM PGO (`-Cprofile-generate` → `llvm-profdata merge` → `-Cprofile-use`), trained on the shared corpus. Measured back-to-back on P-core 0 (`taskset -c 0`, `./scripts/bench-pgo.sh`):

| Target | Workload | Standard release (`lto`, `cgu=1`) | LLVM PGO | Gain | Shipped in release? |
|---|---|---:|---:|---:|---|
| **Rust core** *(Criterion)* | Transliteration | 11.11 ms | **10.87 ms** | **−2.2%** | No *(user's `cargo build`)* |
| **Rust core** *(Criterion)* | Typing (`Normal`) | 25.43 ms | **22.59 ms** | **−11.2%** | No *(user's `cargo build`)* |
| **N-API, Node.js** *(mitata)* | Transliteration | 18.26 ms | **17.34 ms** | **−5.0%** | **Yes** (`release_js.yml`) |
| **N-API, Node.js** *(mitata)* | Typing (`Normal`) | 159.63 ms | **145.03 ms** | **−9.1%** | **Yes** (`release_js.yml`) |
| **Python (PyO3)** *(pytest-bench)* | Transliteration | 19.30 ms | **18.40 ms** | **−4.7%** | **Yes** (`release_python.yml`) |
| **Python (PyO3)** *(pytest-bench)* | Typing (`Normal`) | 149.68 ms | **136.32 ms** | **−8.9%** | **Yes** (`release_python.yml`) |
| **WASM** *(Node, `wasm-opt -O3`, measured at #249)* | Transliteration | **21.34 ms** *(med)* | 21.74 ms *(med)* | +1.9% *(+6 KB raw / +1.5 KB gz)* | **Skipped** |

### Intentionally Skipped

- **PGO for WebAssembly:** Cross-target PGO grew `lipilekhika.wasm` by +6 KB raw / +1.5 KB gzip (`369.5 → 375.4 KB`, `98.0 → 99.5 KB`) and slightly slowed median runtime in V8 TurboFan: WASM's structured control flow cannot use hardware block-placement layout the way native x86_64/arm64 binaries do, while aggressive PGO inlining bloated hot functions.
- **Explicit SIMD (SWAR / SSE2 `movemask`):** Prototyped and benchmarked across 5 variants on the full corpus. Every SIMD cursor variant was **6.5–9% slower** end-to-end: Indic text is 3-byte UTF-8 (so ASCII probes fail on almost every block), 87% of skip/digit characters stand alone, and 99.93% of trie checks have ≤2 targets (nothing to vectorize).

---

## 8. History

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

*(Earlier corpus had 8,879 cases vs 9,778 today after adding IAST/ITRANS/HK/SLP1.)*
