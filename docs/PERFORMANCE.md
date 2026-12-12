# Performance & Architecture Notes

Detailed benchmarks, per-category latencies (`p75` / `p99`), memory footprint, and optimization history for Lipi Lekhika's three independent core engines (**Rust**, **Go**, **JavaScript/TypeScript**) and Rust-backed bindings (**Python**, **WASM**, **N-API**, **Kotlin**, **Dart**).

> **Benchmark machine:** Intel Core i5-12450H (12 threads, up to 4.40 GHz, x86_64 Linux)  
> **Corpus:** Shared [`test_data`](./../test_data) suite — **9,778** transliteration cases (~2.41 MB UTF-8 input, median 228 B/case), **4,010** `Normal → others` key-by-key typing cases (~750k keystrokes), and **77** targeted typing cases.  
> **How to reproduce:** See [CONTRIBUTING.md#benchmarks](../CONTRIBUTING.md#benchmarks).

---

## 1. Summary & Before/After ([#247](https://github.com/shubhattin/lipilekhika/pull/247))

### Transliteration (one pass over 9,778 cases, 2.41 MB)

| Implementation | Before | After | Speedup | Throughput | Notes |
|---|---:|---:|---:|---:|---|
| **Rust (10 threads)** | 5.7 ms | **2.8 ms** | **2.0×** | ~858 MB/s | Criterion mean (`2.81 ms`) |
| **Go (10 goroutines)** | 16.0 ms | **6.3 ms** | **2.5×** | ~382 MB/s | `testing.B` avg, 7.96 MB / 22.1k allocs |
| **Rust (1 thread)** | 25.3 ms | **11.9 ms** | **2.1×** | ~202 MB/s | Criterion mean (`11.93 ms`) |
| **Python** *(Rust/PyO3)* | 37.4 ms | **20.9 ms** | **1.8×** | ~115 MB/s | pytest-benchmark mean (`20.89 ms`) |
| **Go (1 thread)** | 55.4 ms | **23.4 ms** | **2.4×** | ~103 MB/s | -84% bytes allocated (`50.1 → 8.0 MB/op`) |
| **N-API, Bun** *(Rust)* | 44.1 ms | **30.0 ms** | **1.5×** | ~80 MB/s | mitata avg |
| **WASM, Node.js** *(Rust)* | 65.0 ms | **34.7 ms** | **1.9×** | ~69 MB/s | mitata avg |
| **WASM, Bun** *(Rust)* | 50.8 ms | **35.1 ms** | **1.4×** | ~69 MB/s | mitata avg |
| **N-API, Node.js** *(Rust)* | 53.2 ms | **36.1 ms** | **1.5×** | ~67 MB/s | mitata avg |
| **JavaScript, Node.js** | 198.3 ms | **47.2 ms** | **4.2×** | ~51 MB/s | -71% GC allocations (`25.8 → 8.0 MB/iter`) |
| **JavaScript, Bun** | 130.3 ms | **48.9 ms** | **2.7×** | ~49 MB/s | mitata avg |

### Key-by-Key Typing (4,010 `Normal` cases, ~750k keystrokes)

| Implementation | Before | After | Speedup | Notes |
|---|---:|---:|---:|---|
| **Rust** | 112 ms | **56.8 ms** | **2.0×** | Criterion mean (~76 ns/keystroke) |
| **Go** | 267 ms | **133 ms** | **2.0×** | `testing.B` avg, -36% bytes allocated |
| **Python** *(Rust/PyO3)* | 250 ms | **188 ms** | **1.3×** | pytest-benchmark mean (FFI-dominated) |
| **N-API, Node.js** *(Rust)* | 408 ms | **323 ms** | **1.3×** | mitata avg |
| **JavaScript, Bun** | 1,254 ms | **328 ms** | **3.8×** | Faster than Bun N-API (no per-key FFI crossing) |
| **JavaScript, Node.js** | 1,715 ms | **343 ms** | **5.0×** | -87% GC churn (`132 → 17.2 MB/iter`), within 6% of N-API |
| **N-API, Bun** *(Rust)* | 411 ms | **349 ms** | **1.2×** | mitata avg |

*Kotlin (JVM/JNI) and Dart (FFI) also wrap the Rust core and inherit its ~2× speedup; they were previously measured at 39.9 ms / 243 ms (Kotlin) and 106 ms / 957 ms (Dart) before [#247](https://github.com/shubhattin/lipilekhika/pull/247).*

---

## 2. Latency Distributions (`min`, `avg`, `p75`, `p99`) & Memory

### Transliteration (`transliteration_all_cases`, 9,778 cases)

| Runtime / Suite | Avg | Min | p75 | p99 | Memory / Allocs per pass |
|---|---:|---:|---:|---:|---|
| Rust (Criterion) | 11.93 ms | 11.92 ms *(CI lo)* | — | 11.94 ms *(CI hi)* | ~1 output `String`/call |
| Go (`testing.B`, 5 runs) | 23.43 ms | 23.16 ms | 23.58 ms | 23.78 ms *(max)* | 7.96 MB, 22,107 allocs |
| Python (pytest-benchmark) | 20.89 ms | 20.44 ms | 20.76 ms *(med)* | 21.72 ms *(max)* | IQR 0.46 ms (42 rounds) |
| N-API, Bun (mitata) | 30.05 ms | 29.41 ms | 30.11 ms | 30.85 ms | 4.34 MB p75 |
| WASM, Node.js (mitata) | 34.70 ms | 34.24 ms | 34.83 ms | 35.05 ms | 23.71 MB p75 |
| WASM, Bun (mitata) | 35.06 ms | 34.80 ms | 35.24 ms | 35.53 ms | 7.62 MB p75 |
| N-API, Node.js (mitata) | 36.13 ms | 35.87 ms | 36.27 ms | 36.35 ms | 21.13 MB p75 |
| JS, Node.js (mitata) | 47.24 ms | 46.79 ms | 47.44 ms | 47.71 ms | 8.04 MB p75 |
| JS, Bun (mitata) | 48.91 ms | 46.40 ms | 49.99 ms | 50.95 ms | 4.86 MB p75 |

### Typing (`typing_emulation_normal_to_others` & `typing_cases`)

| Runtime / Suite | `normal_to_others` Avg (p75 / p99) | `typing_cases` Avg (p75 / p99) | Memory / Allocs (`normal_to_others`) |
|---|---|---|---|
| Rust (Criterion) | 56.84 ms *(56.44–57.48 ms CI)* | 74.4 µs *(74.3–74.5 µs CI)* | Reused scratch buffer |
| Go (`testing.B`) | 133.2 ms *(133.5 / 133.9 ms)* | 219 µs *(219 / 220 µs)* | 24.2 MB, 1.54M allocs |
| Python (pytest-benchmark) | 187.9 ms *(med 187.9 / max 188.3 ms)* | 328 µs *(med 327 / max 735 µs)* | IQR 0.41 ms |
| N-API, Node.js (mitata) | 323.2 ms *(322.2 / 324.0 ms)* | 735 µs *(708 µs / 1.87 ms)* | 5.14 MB p75 |
| JS, Bun (mitata) | 328.2 ms *(339.3 / 345.4 ms)* | 743 µs *(749 µs / 1.29 ms)* | 17.37 MB p75 |
| JS, Node.js (mitata) | 343.2 ms *(342.7 / 354.2 ms)* | 949 µs *(809 µs / 2.94 ms)* | 17.15 MB p75 |
| N-API, Bun (mitata) | 349.4 ms *(351.5 / 353.3 ms)* | 787 µs *(788 / 930 µs)* | 9.42 MB p75 |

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
- **Pure JS is now faster than WASM and N-API on `Brahmic → Brahmic`** (`9.37 ms` vs `11.20 ms` / `13.78 ms`) because it runs directly on UTF-16 strings with a single `Uint16Array` load per character, avoiding JS↔Rust UTF-16/UTF-8 string marshalling.
- **Rust/WASM/N-API still win decisively on heavy/complex paths** — ~3.9× faster than pure JS on Tamil-Extended (`2.36 ms` vs `9.24 ms`), ~2–4× faster on custom-option rules, and scalable across threads (2.8 ms on 10 threads in Rust).

---

## 4. Historical Evolution

| Milestone | Rust (translit) | JS Node (translit) | Key change |
|---|---:|---:|---|
| Initial Rust port | ~439 ms | ~740 ms | Line-by-line port of original binary-search JS engine |
| HashMap + `Vec<char>` | ~155 ms | ~460 ms | O(1) hash lookups instead of binary search |
| Fewer allocs + `no_std` | ~51 ms | ~340 ms | Removed heap churn, `no_std` + `alloc` (`-12 ms`) |
| Dense char tables + buffer reuse | ~25.3 ms | ~198.3 ms | `CharIndexTable`, scratch buffers, split core modules |
| **Streaming fast paths + compact trie ([#247](https://github.com/shubhattin/lipilekhika/pull/247))** | **11.9 ms** | **47.2 ms** | Combined char tables, 2-slot inline trie, flat metadata, packed 3-byte context, zero-cursor streaming loops |

*(Earlier corpus had 8,879 cases vs 9,778 today after adding IAST/ITRANS/HK/SLP1.)*

---

## 5. How the Engine Works Under the Hood

Five shared algorithmic & data-layout optimizations power Rust, Go, and JS alike:

1. **Zero-cursor streaming fast paths** *(~55–65% of the speedup)*  
   Over 95% of calls have no custom rules, aren't Tamil-Extended, and don't use Sinhala conjunct-enabling ZWJ. Three mode-specialized streaming loops (`Brahmic → Brahmic`, `Other → Brahmic` [one-shot & typing], `Brahmic → Other`) scan input directly without pre-building a cursor table, piece-offset array, or per-call context object. Differential parity tests in all three languages verify they match the generic cursor path identically.
2. **Combined single-lookup `CharIndexTable` + inline primary Unicode block** *(~15–20%)*  
   Previously, 80–97% of Brahmic characters missed Step 1 (`text_to_krama_map`) before hitting Step 2 (`krama_text_arr`), after checking skip chars first. A single `u16` lookup table now encodes skip chars, Step 1 map starts, and Step 2 direct krama indices together, with the script's most-populated 128-codepoint block stored inline (no block-search loop on the hot path).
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
| Padded `krama_text_blob` + 8-byte unaligned `u64` copy | ✅ | ❌ | ❌ | Rust-only (`unsafe` raw pointer write); Go/JS append slices/strings safely |
| `decode_utf8_unchecked` | ✅ | ❌ | ❌ | Rust `&str` guarantees valid UTF-8; Go uses inline ASCII check + `utf8.DecodeRuneInString` |
| `Cow::Borrowed` skip-copy on output replace rules | ✅ | N/A | N/A | Go and JS strings are already immutable references |
| Zero-copy `unsafe.String` on unshared output buffer | N/A | ✅ | N/A | Matches Go stdlib `strings.Builder.String()`, halving one-shot allocations (-84% bytes) |
| Synchronous cached-script lookup (skip `Promise.all`) | N/A | N/A | ✅ | Eliminates per-call `Promise.all` array + microtask hops on cached scripts |

---

## 6. Load-Time & Memory Trade-offs

**Rust (and everything built on it: Python, WASM, N-API, Kotlin, Dart)** reads its script data in place. `lipi_data.bin` already holds every lookup table in the layout the engine uses: the combined char tables, the compact trie entries, the hash tables, krama metadata, and the custom option rules. It is embedded 8-byte aligned and validated once, and the engine borrows `&'static` slices straight from it. Nothing is decoded and nothing is built per script. The format is described in [`lipi_data_bin.ts`](../lipi_script_data/src/lipi_data_bin.ts), which writes the file.

| Rust, all 24 scripts | Before (bincode + tables built on load) | Now (read in place) |
| --- | --- | --- |
| `lipi_data.bin` raw / gzip / brotli | 70 KB / 17 KB / 11 KB | 231 KB / 36 KB / 25 KB |
| WASM raw / gzip / brotli | 315 KB / 108 KB / 84 KB | 366 KB / 96 KB / 74 KB |
| Native binary (stripped, x86_64) | 654 KB | 698 KB |
| Heap allocations on first call (`namaste`, Normal → Devanagari) | 24,960 (1.72 MB) | 5 (17 KB) |
| Live heap after loading every script | 1.53 MB | 19 KB |
| First call (cold process) | ~2.4 ms | ~0.1 ms |
| First call (WASM in Node) | ~37 ms | ~8.5 ms |
| WASM linear memory after loading every script | 2.5 MB | 1.3 MB |

The WASM binary compresses smaller even though the data grew. Its code shrank by 101 KB (225 → 124 KB), because the bincode/serde decoder and the table-building code are gone. Its data grew by 153 KB (87 → 240 KB), but the tables (mostly empty 128-slot `u16` blocks) compress about 8:1, against about 2.8:1 for code. Native binaries, which are not downloaded compressed, are 44 KB larger.

**Go and JS** still build their derived tables **once per script on first load** and cache them for the lifetime of the process:

- **Total added RAM (all 24 scripts loaded):** ~216 KB in Go, ~158 KB in JS (or ~12–15 KB for a typical 2-script pair in JS, since scripts load lazily on demand).
- **One-time init cost (all 24 scripts):** ~8 ms in Go, ~20 ms in JS (~0.8 ms/script).
- **Why not pre-serialize there too?** Shipping the tables would grow the npm bundle by several times. The tables are cheap to compute from L1-resident data in microseconds, and each language keeps its own in-memory layout (JS's SoA TypedArrays). Go's embedded `.gob` files are decoded once, so they cannot be read in place either.

---

## 7. What We Tested and Intentionally Skipped

- **Explicit SIMD (SWAR / SSE2 `movemask`):** Prototyped and benchmarked across 5 variants on the full corpus. Every SIMD cursor variant was **6.5–9% slower** end-to-end: Indic text is 3-byte UTF-8 (so ASCII probes fail on almost every block), 87% of skip/digit characters stand alone, and 99.93% of trie checks have ≤2 targets (nothing to vectorize).
- **LLVM Profile-Guided Optimization (PGO):** Measured with `llvm-profdata` on the Rust core — delivered an additional **~7.5%** on transliteration (`12.0 → 11.1 ms`) and **~9.3%** on typing (`54.9 → 49.8 ms`). Not enabled in default release workflows because it adds a 2-pass instrumented build per target architecture (cross-compiled Android/WASM/macOS/Windows wheels) for a modest single-digit gain.
