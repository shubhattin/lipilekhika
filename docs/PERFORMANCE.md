# Performance & Architecture Notes

Benchmarks, latency distributions (`p75` / `p99`), memory, load time and package sizes, and how the engines work, for Lipi Lekhika's three independent core engines (**Rust**, **Go**, **JavaScript/TypeScript**) and the Rust-backed bindings (**Python**, **WASM**, **N-API**, **Kotlin**, **Dart**).

> **Benchmark machine:** Intel Core i5-12450H (12 threads, up to 4.40 GHz, x86_64 Linux)  
> **Corpus:** Shared [`test_data`](./../test_data) suite: **9,778** transliteration cases (~2.41 MB UTF-8 input, median 228 B/case), **4,010** `Normal → others` key-by-key typing cases (~750k keystrokes), and **77** targeted typing cases.  
> **How to reproduce:** See [CONTRIBUTING.md#benchmarks](../CONTRIBUTING.md#benchmarks).  
> **Measuring small differences:** Rust timings move by up to ~3% with code layout alone (where the linker happens to place the hot loops), so confirm a gap of a few percent with cycle counts on a fixed workload (`perf stat -e cycles:u`), and compare more than one build.

---

## 1. Summary

### Transliteration (one pass over 9,778 cases, 2.41 MB)

| Implementation | Time | Throughput | Notes |
|---|---:|---:|---|
| **Rust (10 threads)** | **2.8 ms** | ~864 MB/s | Criterion mean |
| **Go (10 goroutines)** | **6.3 ms** | ~382 MB/s | `testing.B` avg, 7.96 MB / 22.1k allocs |
| **Rust (1 thread)** | **11.7 ms** | ~206 MB/s | Criterion mean |
| **Python** *(Rust/PyO3)* | **20.7 ms** | ~116 MB/s | pytest-benchmark mean |
| **Go (1 thread)** | **23.4 ms** | ~103 MB/s | 8.0 MB allocated per pass |
| **N-API, Bun** *(Rust)* | **30.2 ms** | ~80 MB/s | mitata avg |
| **WASM, Node.js** *(Rust)* | **35.0 ms** | ~69 MB/s | mitata avg |
| **N-API, Node.js** *(Rust)* | **36.4 ms** | ~66 MB/s | mitata avg |
| **WASM, Bun** *(Rust)* | **36.7 ms** | ~66 MB/s | mitata avg |
| **JavaScript, Node.js** | **47.2 ms** | ~51 MB/s | 8.0 MB of GC allocations per pass |
| **JavaScript, Bun** | **48.9 ms** | ~49 MB/s | mitata avg |

### Key-by-Key Typing (4,010 `Normal` cases, ~750k keystrokes)

| Implementation | Time | Notes |
|---|---:|---|
| **Rust** | **56.8 ms** | Criterion mean (~76 ns/keystroke) |
| **Go** | **133 ms** | `testing.B` avg |
| **Python** *(Rust/PyO3)* | **187 ms** | pytest-benchmark mean (FFI-dominated) |
| **N-API, Node.js** *(Rust)* | **326 ms** | mitata avg |
| **JavaScript, Bun** | **328 ms** | Faster than Bun N-API (no per-key FFI crossing) |
| **JavaScript, Node.js** | **343 ms** | 17.2 MB of GC allocations per pass, within 6% of N-API |
| **N-API, Bun** *(Rust)* | **350 ms** | mitata avg |

*Kotlin (JVM/JNI) and Dart (FFI) wrap the same Rust core. Kotlin has a JUnit benchmark (see [CONTRIBUTING.md#benchmarks](../CONTRIBUTING.md#benchmarks)); neither is in these tables.*

---

## 2. Latency Distributions (`min`, `avg`, `p75`, `p99`) & Memory

### Transliteration (`transliteration_all_cases`, 9,778 cases)

| Runtime / Suite | Avg | Min | p75 | p99 | Memory / Allocs per pass |
|---|---:|---:|---:|---:|---|
| Rust (Criterion) | 11.71 ms | 11.69 ms *(CI lo)* | — | 11.76 ms *(CI hi)* | ~1 output `String`/call |
| Python (pytest-benchmark) | 20.72 ms | 20.15 ms | 20.56 ms *(med)* | 22.42 ms *(max)* | IQR 0.49 ms (44 rounds) |
| Go (`testing.B`, 5 runs) | 23.43 ms | 23.16 ms | 23.58 ms | 23.78 ms *(max)* | 7.96 MB, 22,107 allocs |
| N-API, Bun (mitata) | 30.22 ms | 29.54 ms | 30.45 ms | 30.83 ms | 4.34 MB p75 |
| WASM, Node.js (mitata) | 35.03 ms | 33.97 ms | 35.34 ms | 36.14 ms | 23.71 MB p75 |
| N-API, Node.js (mitata) | 36.40 ms | 35.96 ms | 36.44 ms | 36.87 ms | 21.13 MB p75 |
| WASM, Bun (mitata) | 36.66 ms | 35.17 ms | 36.90 ms | 38.32 ms | 7.62 MB p75 |
| JS, Node.js (mitata) | 47.24 ms | 46.79 ms | 47.44 ms | 47.71 ms | 8.04 MB p75 |
| JS, Bun (mitata) | 48.91 ms | 46.40 ms | 49.99 ms | 50.95 ms | 4.86 MB p75 |

### Typing (`typing_emulation_normal_to_others` & `typing_cases`)

| Runtime / Suite | `normal_to_others` Avg (p75 / p99) | `typing_cases` Avg (p75 / p99) | Memory / Allocs (`normal_to_others`) |
|---|---|---|---|
| Rust (Criterion) | 56.79 ms *(56.32–57.96 ms CI)* | 75.3 µs *(74.7–76.0 µs CI)* | Reused scratch buffer |
| Go (`testing.B`) | 133.2 ms *(133.5 / 133.9 ms)* | 219 µs *(219 / 220 µs)* | 24.2 MB, 1.54M allocs |
| Python (pytest-benchmark) | 187.1 ms *(med 186.6 / max 189.8 ms)* | 326 µs *(med 325 / max 399 µs)* | IQR 0.42 ms |
| N-API, Node.js (mitata) | 326.2 ms *(320.6 / 323.2 ms)* | 780 µs *(710 µs / 1.99 ms)* | 5.14 MB p75 |
| JS, Bun (mitata) | 328.2 ms *(339.3 / 345.4 ms)* | 743 µs *(749 µs / 1.29 ms)* | 17.37 MB p75 |
| JS, Node.js (mitata) | 343.2 ms *(342.7 / 354.2 ms)* | 949 µs *(809 µs / 2.94 ms)* | 17.15 MB p75 |
| N-API, Bun (mitata) | 349.9 ms *(350.9 / 353.8 ms)* | 810 µs *(800 µs / 1.33 ms)* | 9.42 MB p75 |

---

## 3. Per-Category Breakdown

Breaking the 9,778-case corpus down by workload shows where each engine shines (15–20 warmed rounds per category):

| Category | Cases (UTF-8) | Rust avg (`p75`/`p99`, MB/s) | Go avg (`p75`/`p99`) | Python avg (`p75`/`p99`) | JS Node avg (`p75`/`p99`) | WASM Node avg | N-API Node avg |
|---|---:|---|---|---|---|---:|---:|
| **Brahmic → Brahmic** *(plain)* | 3,946 (1,249 KB) | **2.94 ms** (`2.98`/`3.16`, **414 MB/s**) | 5.70 ms (`6.13`/`8.48`) | 6.41 ms (`6.77`/`7.26`) | **9.37 ms** (`9.72`/`11.18`) | 11.20 ms | 13.78 ms |
| **Other → Brahmic** *(plain)* | 3,584 (496 KB) | **5.12 ms** (`5.16`/`5.27`, **95 MB/s**) | 10.44 ms (`10.49`/`11.56`) | 8.55 ms (`8.81`/`9.09`) | 15.24 ms (`15.71`/`15.89`) | 13.84 ms | 14.20 ms |
| **Brahmic → Other** *(plain)* | 782 (250 KB) | **1.02 ms** (`1.05`/`1.06`, **239 MB/s**) | 1.75 ms (`1.76`/`2.41`) | 1.45 ms (`1.46`/`1.55`) | 2.84 ms (`3.32`/`3.68`) | 2.46 ms | 2.49 ms |
| **Standard schemes** *(IAST/ITRANS/HK/SLP1)* | 775 (234 KB) | **0.90 ms** (`0.91`/`0.95`, **253 MB/s**) | 1.64 ms (`1.67`/`2.30`) | 1.34 ms (`1.36`/`1.44`) | 2.71 ms (`2.88`/`3.49`) | 2.40 ms | 2.43 ms |
| **Custom options** *(generic path)* | 31 (0.8 KB) | **0.02 ms** (`0.02`/`0.02`, **44 MB/s**) | 0.05 ms (`0.05`/`0.06`) | 0.03 ms (`0.03`/`0.03`) | 0.35 ms (`0.41`/`0.49`) | 0.16 ms | 0.08 ms |
| **Tamil-Extended** *(generic path)* | 448 (98 KB) | **1.04 ms** (`1.05`/`1.07`, **92 MB/s**) | 2.78 ms (`3.12`/`3.76`) | 1.46 ms (`1.46`/`1.51`) | 9.24 ms (`9.52`/`10.15`) | 2.36 ms | 2.43 ms |

**Key takeaways from the per-category numbers:**
- **Rust hits 414 MB/s single-threaded** on Brahmic → Brahmic (`2.94 ms` for 1.25 MB across 3,946 calls).
- **Pure JS is faster than WASM and N-API on `Brahmic → Brahmic`** (`9.37 ms` vs `11.20 ms` / `13.78 ms`) because it runs directly on UTF-16 strings with a single `Uint16Array` load per character, avoiding JS↔Rust UTF-16/UTF-8 string marshalling.
- **Rust/WASM/N-API still win decisively on heavy/complex paths** — ~3.9× faster than pure JS on Tamil-Extended (`2.36 ms` vs `9.24 ms`), ~2–4× faster on custom-option rules, and scalable across threads (2.8 ms on 10 threads in Rust).

---

## 4. Load Time, Memory & Package Size

### Rust (and every binding built on it)

The Rust core reads its script data **in place**. `lipi_data.bin` holds every lookup table in the layout the engine uses: combined char tables, compact trie entries, hash tables, krama metadata and the custom option rules. It is embedded 8-byte aligned, validated once on first use, and the engine borrows `&'static` slices straight from it, so nothing is decoded and nothing is built per script. The format is described in [`lipi_data_bin.ts`](../lipi_script_data/src/lipi_data_bin.ts), which writes the file.

| All 24 scripts | |
|---|---:|
| Heap allocations on the first call (`namaste`, Normal → Devanagari) | 5 (17 KB) |
| Live heap after loading every script | 19 KB |
| First call, native (cold process, includes validating the whole file) | ~0.1 ms |
| WASM in Node.js: instantiate (`initSync`) / first call | ~1 ms / ~5 ms |
| WASM linear memory after every script pair | 1.3 MB |

The validation checks the header, section bounds, UTF-8, enum bytes, every index and every hash table. The engine's unchecked reads rely on it.

### Go and JS

Go and JS build their derived tables **once per script on first load** and cache them for the lifetime of the process:

- **Total added RAM (all 24 scripts loaded):** ~216 KB in Go, ~158 KB in JS (or ~12–15 KB for a typical 2-script pair in JS, since scripts load lazily on demand).
- **One-time init cost (all 24 scripts):** ~8 ms in Go, ~20 ms in JS (~0.8 ms/script).
- **Why not pre-serialize there too?** Shipping the tables would grow the npm bundle by several times. The tables are cheap to compute from L1-resident data in microseconds, and each language keeps its own in-memory layout (JS's SoA TypedArrays). Go's embedded `.gob` files are decoded once, so they cannot be read in place either.

### Package Size

Gzip is `gzip -9`, brotli `brotli -q 11`, the WASM built by `packages/js/wasm/gen_wasm.sh` (with `wasm-opt -O`).

| Artifact | Raw | Gzip | Brotli |
|---|---:|---:|---:|
| `lipi_data.bin` (embedded in every Rust build) | 231 KB | 36 KB | 25 KB |
| **WASM** (`lipilekhika.wasm`) | 368 KB | **96 KB** | **74 KB** |
| ↳ code section | 126 KB | 50 KB | |
| ↳ data section (mostly `lipi_data.bin`) | 240 KB | 46 KB | |
| WASM as base64 in the npm package (`bind-*.js`) | 492 KB | 128 KB | 102 KB |
| npm package (tarball / unpacked) | 3.07 MB unpacked | 841 KB tarball | |
| N-API `.node` (linux-x64) | 1,018 KB | 362 KB | |
| Python extension `.so` (linux-x64) | 1,081 KB | | |
| Native binary (stripped, minimal program) | 649 KB | | |

- **The data compresses far better than the code.** The 240 KB data section is mostly sparse 128-slot `u16` blocks and fixed-size records and gzips about 5:1. The machine code gzips about 2.5:1. Prebuilt tables cost raw bytes, but little download.
- **Prefer the `.wasm` file to the base64 copy where you can.** It is 96 KB gzipped instead of 128 KB, cached on its own and compiled while it downloads. `lipilekhika/wasm` picks it automatically in browsers, Workers and Edge (see the WASM docs).

---

## 5. How the Engine Works Under the Hood

Five shared algorithmic & data-layout techniques power Rust, Go, and JS alike (the share of the gain each gave when it was added in brackets):

1. **Zero-cursor streaming fast paths** *(~55–65%)*  
   Over 95% of calls have no custom rules, aren't Tamil-Extended, and don't use Sinhala conjunct-enabling ZWJ. Three mode-specialized streaming loops (`Brahmic → Brahmic`, `Other → Brahmic` [one-shot & typing], `Brahmic → Other`) scan input directly without pre-building a cursor table, piece-offset array, or per-call context object. Differential parity tests in all three languages verify they match the generic cursor path identically.
2. **Combined single-lookup `CharIndexTable` + inline primary Unicode block** *(~15–20%)*  
   80–97% of Brahmic characters are not keys of Step 1 (`text_to_krama_map`) and are read in Step 2 (`krama_text_arr`). One `u16` lookup table encodes skip chars, Step 1 map starts and Step 2 direct krama indices together, so a character takes one lookup instead of three. The script's most-populated 128-codepoint block is looked at first (no block-search loop on the hot path).
3. **Inline 2-slot `CompactTrie`** *(~15–20%)*  
   Across all 24 scripts, **99.93%** of multi-character transition checks have only 1 or 2 possible next characters. Storing two inline `(char, target_index)` pairs plus an overflow table eliminates substring slicing and hash-map lookups on every step of multi-char tokens (`kh`, `Sh`, `kSha`, `RRi`, …).
4. **Flat `KramaMeta` & `ListMeta`** *(~5–10%)*  
   Flattens `krama_text_arr → list_ref → list → type / mAtrA_krama_ref` plus halant/nuqta checks into dense per-krama integer arrays and bitflags — no pointer chasing or string comparisons on the hot path.
5. **Packed 3-byte shift-register `PrevContext`**  
   Context tracking only ever inspects the last 3 items' `ListKind` (3 bits) and whether an item was a nuqta (1 bit). Packing the entire 3-slot window into a single 32-bit integer (`(state << 8) & 0x00FFFFFF | tag`) keeps it in one CPU register.

### Language-Specific Wins (and What Didn't Port)

| Technique | Rust | Go | JS / TS | Why |
|---|:---:|:---:|:---:|---|
| Combined `CharIndexTable` + inline primary block | ✅ | ✅ | ✅ | Portable (`[u16; 128]` / `[128]uint16` / `Uint16Array`) |
| Inline 2-slot `CompactTrie` | ✅ (24 B AoS) | ✅ (24 B AoS) | ✅ (SoA TypedArrays) | JS uses Structure-of-Arrays TypedArrays for zero GC pointer scanning |
| Flat `KramaMeta` + 3-byte shift-register context | ✅ | ✅ | ✅ | Portable across all 3 |
| Zero-cursor streaming fast paths + direct typing path | ✅ | ✅ | ✅ | Portable (UTF-8 in Rust/Go, UTF-16 `charCodeAt` + surrogate check in JS) |
| Script data read in place (prebuilt tables in `lipi_data.bin`, no decoding) | ✅ | ❌ | ❌ | Rust casts the file's sections in place after validating them once; Go decodes its `.gob` files and JS its JSON, then build their tables per script |
| Padded `krama_text_blob` + 8-byte unaligned `u64` copy | ✅ | ❌ | ❌ | Rust-only (`unsafe` raw pointer write); Go/JS append slices/strings safely |
| `decode_utf8_unchecked` | ✅ | ❌ | ❌ | Rust `&str` guarantees valid UTF-8; Go uses inline ASCII check + `utf8.DecodeRuneInString` |
| `Cow::Borrowed` skip-copy on output replace rules | ✅ | N/A | N/A | Go and JS strings are already immutable references |
| Zero-copy `unsafe.String` on unshared output buffer | N/A | ✅ | N/A | Matches Go stdlib `strings.Builder.String()`, halving one-shot allocations (-84% bytes) |
| Synchronous cached-script lookup (skip `Promise.all`) | N/A | N/A | ✅ | Eliminates per-call `Promise.all` array + microtask hops on cached scripts |

---

## 6. What We Tested and Intentionally Skipped

- **Explicit SIMD (SWAR / SSE2 `movemask`):** Prototyped and benchmarked across 5 variants on the full corpus. Every SIMD cursor variant was **6.5–9% slower** end-to-end: Indic text is 3-byte UTF-8 (so ASCII probes fail on almost every block), 87% of skip/digit characters stand alone, and 99.93% of trie checks have ≤2 targets (nothing to vectorize).
- **LLVM Profile-Guided Optimization (PGO):** Measured with `llvm-profdata` on the Rust core — delivered an additional **~7.5%** on transliteration (`12.0 → 11.1 ms`) and **~9.3%** on typing (`54.9 → 49.8 ms`). Not enabled in default release workflows because it adds a 2-pass instrumented build per target architecture (cross-compiled Android/WASM/macOS/Windows wheels) for a modest single-digit gain.

---

## 7. History

| Milestone | Rust (translit) | JS Node (translit) | Key change |
|---|---:|---:|---|
| Initial Rust port | ~439 ms | ~740 ms | Line-by-line port of original binary-search JS engine |
| HashMap + `Vec<char>` | ~155 ms | ~460 ms | O(1) hash lookups instead of binary search |
| Fewer allocs + `no_std` | ~51 ms | ~340 ms | Removed heap churn, `no_std` + `alloc` (`-12 ms`) |
| Dense char tables + buffer reuse | ~25.3 ms | ~198.3 ms | `CharIndexTable`, scratch buffers, split core modules |
| Streaming fast paths + compact trie ([#247](https://github.com/shubhattin/lipilekhika/pull/247)) | 11.9 ms | 47.2 ms | Combined char tables, 2-slot inline trie, flat metadata, packed 3-byte context, zero-cursor streaming loops |
| Zero-copy script data ([#248](https://github.com/shubhattin/lipilekhika/pull/248)) | 11.7 ms | — | Rust reads `lipi_data.bin` in place: first call ~2.4 → ~0.1 ms, 24,960 → 5 allocations, WASM gzip 108 → 96 KB (JS unchanged) |

*(Earlier corpus had 8,879 cases vs 9,778 today after adding IAST/ITRANS/HK/SLP1.)*
