# Performance & Architecture Notes

Benchmarks, latency distributions (`p75` / `p99`), memory, load time and package sizes, and how the engines work, for Lipi Lekhika's three independent core engines (**Rust**, **Go**, **JavaScript/TypeScript**) and the Rust-backed bindings (**Python**, **WASM**, **N-API**, **Kotlin**, **Dart**).

> **Benchmark machine:** Intel Core i5-12450H (12 threads, up to 4.40 GHz, x86_64 Linux)  
> **Corpus:** Shared [`test_data`](./../test_data) suite: **9,778** transliteration cases (~2.41 MB UTF-8 input, median 228 B/case), **4,010** `Normal → others` key-by-key typing cases (~750k keystrokes), and **77** targeted typing cases.  
> **How to reproduce:** See [CONTRIBUTING.md#benchmarks](../CONTRIBUTING.md#benchmarks).  
> **Measuring small differences:** Rust timings move by up to ~3% with code layout alone (where the linker happens to place the hot loops), so confirm a gap of a few percent with cycle counts on a fixed workload (`perf stat -e cycles:u`), and compare more than one build.

---

## 1. Summary

### Transliteration (one pass over 9,778 cases, 2.41 MB)

Shipped package builds are shown (LLVM PGO for N-API and Python release binaries; standard release builds for Rust, Go, Kotlin, WASM `-O3`, and pure JS — see [Section 6](#6-llvm-pgo--what-we-tested-and-skipped) for Non-PGO vs PGO).

| Implementation | Time | Throughput | Notes |
|---|---:|---:|---|
| **Rust (10 threads)** | **2.8 ms** | ~858 MB/s | Criterion mean |
| **Go (10 goroutines)** | **6.2 ms** | ~389 MB/s | `testing.B` avg, 7.96 MB / 22.1k allocs |
| **Rust (1 thread)** | **11.2 ms** | ~215 MB/s | Criterion mean (`10.9 ms` with PGO) |
| **N-API, Node.js** *(Rust, PGO)* | **17.6 ms** | ~137 MB/s | mitata avg, 6.52 MB p75 |
| **Python** *(Rust/PyO3, PGO)* | **18.4 ms** | ~131 MB/s | pytest-benchmark mean |
| **Kotlin** *(Rust/JNI, JVM)* | **18.6 ms** | ~130 MB/s | JUnit avg (10 passes, min `17.7 ms`) |
| **N-API, Bun** *(Rust, PGO)* | **21.0 ms** | ~115 MB/s | mitata avg, 3.62 MB p75 |
| **Go (1 thread)** | **24.1 ms** | ~100 MB/s | 7.96 MB / 22.1k allocs per pass |
| **WASM, Node.js** *(Rust, `-O3`)* | **26.3 ms** | ~92 MB/s | mitata avg, 5.01 MB p75 |
| **WASM, Bun** *(Rust, `-O3`)* | **28.2 ms** | ~85 MB/s | mitata avg, 4.85 MB p75 |
| **JavaScript, Bun** | **39.8 ms** | ~61 MB/s | mitata avg, 3.68 MB p75 |
| **JavaScript, Node.js** | **40.9 ms** | ~59 MB/s | mitata avg, 1.57 MB p75 |

### Key-by-Key Typing (4,010 `Normal` cases, ~750k keystrokes)

| Implementation | Time | Notes |
|---|---:|---|
| **Rust** | **25.6 ms** | Criterion mean (~34 ns/keystroke; `22.6 ms` with PGO) |
| **Kotlin** *(Rust/JNI, JVM)* | **118.8 ms** | JUnit avg (10 passes, min `111.2 ms`) |
| **Go** | **132.5 ms** | `testing.B` avg |
| **Python** *(Rust/PyO3, PGO)* | **136.3 ms** | pytest-benchmark mean |
| **N-API, Node.js** *(Rust, PGO)* | **142.7 ms** | mitata avg, **2.41×** faster than pure JS Node |
| **N-API, Bun** *(Rust, PGO)* | **172.0 ms** | mitata avg, **1.94×** faster than pure JS Bun |
| **JavaScript, Bun** | **334.5 ms** | mitata avg |
| **JavaScript, Node.js** | **343.9 ms** | mitata avg, 16.0 MB of GC allocations per pass |

*Dart (FFI) wraps the same Rust core (not measured in these tables).*

---

## 2. Latency Distributions (`min`, `avg`, `p75`, `p99`) & Memory

### Transliteration (`transliteration_all_cases`, 9,778 cases)

| Runtime / Suite | Avg | Min | p75 | p99 | Memory / Allocs per pass |
|---|---:|---:|---:|---:|---|
| Rust (Criterion) | 11.19 ms | 11.17 ms *(CI lo)* | — | 11.21 ms *(CI hi)* | ~1 output `String`/call |
| N-API, Node.js (mitata, PGO) | 17.59 ms | 17.28 ms | 17.68 ms | 18.05 ms | 6.52 MB p75 |
| Python (pytest-benchmark, PGO) | 18.40 ms | 17.54 ms | 18.12–18.62 ms *(med)* | — | IQR 0.85–0.94 ms (~50 rounds) |
| Kotlin, JVM/JNI (JUnit, 10 passes) | 18.57 ms | 17.69 ms | — | — | Stack-buffered UTF-16 JNI |
| N-API, Bun (mitata, PGO) | 21.04 ms | 20.32 ms | 21.41 ms | 22.02 ms | 3.62 MB p75 |
| Go (`testing.B`, 3 runs) | 24.14 ms | 23.85 ms | 24.20 ms *(med)* | 24.38 ms *(max)* | 7.96 MB, 22,107 allocs |
| WASM, Node.js (mitata, `-O3`) | 26.25 ms | 25.36 ms | 26.65 ms | 27.80 ms | 5.01 MB p75 |
| WASM, Bun (mitata, `-O3`) | 28.17 ms | 27.35 ms | 28.47 ms | 29.04 ms | 4.85 MB p75 |
| JS, Bun (mitata) | 39.76 ms | 37.31 ms | 40.35 ms | 42.20 ms | 3.68 MB p75 |
| JS, Node.js (mitata) | 40.93 ms | 39.64 ms | 41.75 ms | 42.09 ms | 1.57 MB p75 |

### Typing (`typing_emulation_normal_to_others` & `typing_cases`)

| Runtime / Suite | `normal_to_others` Avg (p75 / p99) | `typing_cases` Avg (p75 / p99) | Memory / Allocs (`normal_to_others`) |
|---|---|---|---|
| Rust (Criterion) | 25.64 ms *(25.58–25.72 ms CI)* | 53.6 µs *(53.59–53.65 µs CI)* | Checkpointed resume, reused scratch buffer |
| Kotlin, JVM/JNI (JUnit) | 118.8 ms *(min 111.2 ms)* | — | Packed `jlong` counts + `jchar` input |
| Go (`testing.B`) | 132.5 ms *(132.0–133.3 ms)* | 219 µs *(217–223 µs)* | 24.2 MB, 1.54M allocs |
| Python (pytest-benchmark, PGO) | 136.3 ms *(med 135.0–137.2 ms, min 134.7 ms)* | 266 µs *(med 265 µs)* | IQR 0.40–2.76 ms |
| N-API, Node.js (mitata, PGO) | 142.7 ms *(142.1 / 143.5 ms)* | 437 µs *(397 µs / 2.60 ms)* | 5.15 MB p75 |
| N-API, Bun (mitata, PGO) | 172.0 ms *(174.0 / 175.0 ms)* | 473 µs *(477 / 796 µs)* | 12.39 MB p75 |
| JS, Bun (mitata) | 334.5 ms *(352.3 / 352.7 ms)* | 706 µs *(713 µs / 1.40 ms)* | 10.03 MB p75 |
| JS, Node.js (mitata) | 343.9 ms *(348.7 / 361.2 ms)* | 916 µs *(791 µs / 3.29 ms)* | 16.00 MB p75 |

---

## 3. Per-Category Breakdown

Breaking the 9,778-case corpus down by workload shows where each engine shines (15–20 warmed rounds per category; PGO builds for Python and N-API). *Measured at [#249](https://github.com/shubhattin/lipilekhika/pull/249), before [#252](https://github.com/shubhattin/lipilekhika/pull/252) gave Rust the Brahmic-first char lookup and the `Other → Other` streaming path (`Standard schemes` and the Brahmic input rows are a little faster in Rust now).*

| Category | Cases (UTF-8) | Rust avg (`p75`/`p99`, MB/s) | Go avg (`p75`/`p99`) | Python PGO avg (`p75`/`p99`) | JS Node avg (`p75`/`p99`) | WASM Node avg | N-API Node PGO avg |
|---|---:|---|---|---|---|---:|---:|
| **Brahmic → Brahmic** *(plain)* | 3,946 (1,249 KB) | **2.94 ms** (`2.98`/`3.16`, **414 MB/s**) | 5.70 ms (`6.13`/`8.48`) | **4.99 ms** (`5.02`/`5.34`) | 6.56 ms (`6.69`/`7.16`) | 8.55 ms | **5.20 ms** |
| **Other → Brahmic** *(plain)* | 3,584 (496 KB) | **5.12 ms** (`5.16`/`5.27`, **95 MB/s**) | 10.44 ms (`10.49`/`11.56`) | **7.32 ms** (`7.36`/`7.51`) | 11.57 ms (`11.71`/`11.80`) | 10.26 ms | **7.07 ms** |
| **Brahmic → Other** *(plain)* | 782 (250 KB) | **1.02 ms** (`1.05`/`1.06`, **239 MB/s**) | 1.75 ms (`1.76`/`2.41`) | **1.26 ms** (`1.27`/`1.29`) | 2.06 ms (`2.22`/`2.66`) | 2.00 ms | **1.38 ms** |
| **Standard schemes** *(IAST/ITRANS/HK/SLP1)* | 775 (234 KB) | **0.90 ms** (`0.91`/`0.95`, **253 MB/s**) | 1.64 ms (`1.67`/`2.30`) | **1.13 ms** (`1.15`/`1.19`) | 1.96 ms (`2.07`/`2.31`) | 1.85 ms | **1.25 ms** |
| **Custom options** *(generic path)* | 31 (0.8 KB) | **0.02 ms** (`0.02`/`0.02`, **44 MB/s**) | 0.05 ms (`0.05`/`0.06`) | **0.02 ms** (`0.02`/`0.02`) | 0.28 ms (`0.34`/`0.46`) | 0.14 ms | **0.05 ms** |
| **Tamil-Extended** *(generic path)* | 448 (98 KB) | **1.04 ms** (`1.05`/`1.07`, **92 MB/s**) | 2.78 ms (`3.12`/`3.76`) | **1.31 ms** (`1.32`/`1.33`) | 8.52 ms (`8.75`/`9.26`) | 1.88 ms | **1.33 ms** |

**Key takeaways from the per-category numbers:**
- **Rust hits 414 MB/s single-threaded** on Brahmic → Brahmic (`2.94 ms` for 1.25 MB across 3,946 calls).
- **N-API Node (PGO) now beats pure JS in every single category** — including `Brahmic → Brahmic` (`5.20 ms` vs `6.56 ms`, down from `13.78 ms` before the UTF-16/Latin-1 N-API fast path) — and is **6.4× faster** than pure JS on `Tamil-Extended` (`1.33 ms` vs `8.52 ms`).
- **Pure JS still edges out WASM on `Brahmic → Brahmic`** (`6.56 ms` vs `8.55 ms`) because JS operates directly on V8 UTF-16 strings without WASM linear-memory UTF-8 encoding/decoding, while WASM beats pure JS in every other category (**4.5× faster** on `Tamil-Extended`).

---

## 4. Load Time, Memory & Package Size

### Rust (and every binding built on it)

The Rust core reads its script data **in place**. `lipi_data.bin` holds every lookup table in the layout the engine uses: combined char tables, compact trie entries, hash tables, krama metadata and the custom option rules. It is embedded 8-byte aligned, validated once on first use, and the engine borrows `&'static` slices straight from it, so nothing is decoded and nothing is built per script. The format is described in [`lipi_data_bin.ts`](../lipi_script_data/src/lipi_data_bin.ts), which writes the file.

| All 24 scripts | |
|---|---:|
| Heap allocations on the first call (`namaste`, Normal → Devanagari) | 5 (17 KB) |
| Live heap after loading every script | 19 KB |
| First call, native (cold process, includes validating the whole file) | ~0.1 ms |
| WASM in Node.js: instantiate (`initSync`) / first call | ~0.6 ms / ~4 ms |
| WASM linear memory after every script pair | 1.2 MB |

The validation checks the header, section bounds, UTF-8, enum bytes, every index and every hash table. The engine's unchecked reads rely on it.

### Go and JS

- **Go** embeds the same `lipi_data.bin` v4 (`84 KB` / `81.8 KiB`) directly as a `string` (`//go:embed`, zero GC pointers) and validates/decodes it once via `sync.Once` without `encoding/gob` or `reflect`:
  - **First call (cold process, all 24 scripts loaded):** `0.13–0.19 ms` (**~16× faster** than `2.4–3.6 ms` with `.gob`), `177 KB` heap delta (**−93%** vs `2.60 MB`), `103` allocations (**−99.5%** vs `19,909`).
- **JS** loads compact tuple-encoded JSON lazily per script (`62 KB` raw total across all 24 scripts + 7 deduplicated shared typing maps) and builds its SoA TypedArray tables once per script:
  - **Total added RAM (all 24 scripts loaded):** ~158 KB in JS (~12–15 KB for a typical 2-script pair, since scripts load lazily on demand).
  - **One-time init cost (all 24 scripts):** ~20 ms in JS (~0.8 ms/script).
  - **Why not pre-serialize in JS too?** Shipping the tables would grow the npm bundle by several times. The tables are cheap to compute from L1-resident data in microseconds, and JS keeps its own SoA TypedArray in-memory layout. Rust and Go both embed the prebuilt `lipi_data.bin` directly.

### Package Size

Gzip is `gzip -9`, brotli `brotli -q 11`, the WASM built by `packages/js/wasm/gen_wasm.sh` (with `wasm-opt -O3`).

| Artifact | Raw | Gzip | Brotli |
|---|---:|---:|---:|
| `lipi_data.bin` (embedded in Rust & Go builds) | **84 KB** | **29 KB** | **21 KB** |
| **WASM** (`lipilekhika.wasm`) | **192 KB** | **76 KB** | **60 KB** |
| ↳ code section | 100 KB | 41 KB | 34 KB |
| ↳ data section (mostly `lipi_data.bin`) | 92 KB | 34 KB | 25 KB |
| WASM as base64 in the npm package (`bind-*.js`) | **257 KB** | **99 KB** | **81 KB** |
| JS script data (24 scripts + 7 shared typing maps) | **62 KB** | **23 KB** *(12 KB merged)* | **19 KB** *(9 KB merged)* |
| UMD bundle (`lipilekhika.umd.js`, code only) | 52 KB | 17 KB | 15 KB |
| npm package (tarball / unpacked) | **2.2 MB** unpacked | **809 KB** tarball | |
| N-API `.node` (linux-x64, stripped) | **915 KB** | **376 KB** | 307 KB |
| Python extension `.so` (linux-x64, stripped, PGO) | 1,023 KB | | |
| Native Rust binary (stripped, minimal program) | 649 KB | | |
| Native Go binary (stripped, minimal program) | **1.81 MB** | | |

- **Compacting `lipi_data.bin` v4 cut raw WASM nearly in half (`370 → 192 KB`, −48%) and gzip by 21% (`96 → 76 KB`).** Deduplicating shared typing maps, using SoA map columns, inline single-krama indices, 12-byte compact trie records, and dropping `list_meta` shrunk `lipi_data.bin` from `231 KB` to `84 KB` (−64%) while also cutting the WASM code section from `126 KB` to `100 KB`.
- **Prefer the `.wasm` file to the base64 copy where you can.** It is 76 KB gzipped instead of 99 KB, cached on its own and compiled while it downloads. `lipilekhika/wasm` picks it automatically in browsers, Workers and Edge (see the WASM docs).

---

## 5. How the Engine Works Under the Hood

Five shared algorithmic & data-layout techniques power Rust, Go, and JS alike (the share of the gain each gave when it was added in brackets):

1. **Zero-cursor streaming fast paths** *(~55–65%)*  
   Over 95% of calls have no custom rules, aren't Tamil-Extended, and don't use Sinhala conjunct-enabling ZWJ. Mode-specialized streaming loops (`Brahmic → Brahmic`, `Other → Brahmic` [one-shot & typing], `Brahmic → Other`, and in Rust also `Other → Other` [one-shot & typing]) scan input directly without pre-building a cursor table, piece-offset array, or per-call context object. Differential parity tests in all three languages verify they match the generic cursor path identically.
2. **Combined single-lookup `CharIndexTable` + inline primary Unicode block** *(~15–20%)*  
   80–97% of Brahmic characters are not keys of Step 1 (`text_to_krama_map`) and are read in Step 2 (`krama_text_arr`). One `u16` lookup table encodes skip chars, Step 1 map starts and Step 2 direct krama indices together, so a character takes one lookup instead of three. The script's most-populated 128-codepoint block is looked at first (no block-search loop on the hot path).
3. **Inline 2-slot `CompactTrie`** *(~15–20%)*  
   Across all 24 scripts, **99.93%** of multi-character transition checks have only 1 or 2 possible next characters. Storing two inline `(char, target_index)` pairs plus an overflow table eliminates substring slicing and hash-map lookups on every step of multi-char tokens (`kh`, `Sh`, `kSha`, `RRi`, …).
4. **Flat `KramaMeta` & `ListMeta`** *(~5–10%)*  
   Flattens `krama_text_arr → list_ref → list → type / mAtrA_krama_ref` plus halant/nuqta checks into dense per-krama integer arrays and bitflags — no pointer chasing or string comparisons on the hot path.
5. **Packed 3-byte shift-register `PrevContext`**  
   Context tracking only ever inspects the last 3 items' `ListKind` (3 bits) and whether an item was a nuqta (1 bit). Packing the entire 3-slot window into a single 32-bit integer (`(state << 8) & 0x00FFFFFF | tag`) keeps it in one CPU register.

### Incremental Typing (Rust)

Typing used to transliterate the whole pending word again on every key, so a word of `n` keys cost `O(n²)`. The Rust `TypingContext` now saves a checkpoint `(input position, output length, PrevContext)` just before the last token that a later key can still change, and resumes from it, so each key costs about the same whatever the word length. The diff against the previous output compares 8 bytes at a time (`u64` XOR + `trailing_zeros`), and `emulate_typing` borrows the added text instead of allocating a `String` per key. This took Rust typing from `57.3 ms` to `25.6 ms` (**−55%**), and every binding with it (Kotlin `154 → 119 ms`, Python `168 → 136 ms`, N-API Node `166 → 143 ms`). A test checks every key of the corpus against a full re-transliteration, including option changes mid-word.

### Language-Specific Wins (and What Didn't Port)

| Technique | Rust | Go | JS / TS | Why |
|---|:---:|:---:|:---:|---|
| Combined `CharIndexTable` + inline primary block | ✅ | ✅ | ✅ | Portable (`[u16; 128]` / `[128]uint16` / `Uint16Array`) |
| Brahmic-first char lookup + `0xE0` 3-byte UTF-8 decode | ✅ | ❌ | ❌ | Rust looks in the script's primary block before the ASCII table, and decodes the 3-byte Indic range (all `0xE0 …`) in one branch |
| `Other → Other` streaming fast path | ✅ | ❌ | ❌ | Rust-only for now (IAST/ITRANS/HK/SLP1/Normal pairs and `TypingToOther`) |
| Checkpointed incremental typing + 8-byte diff | ✅ | ❌ | ❌ | Rust-only for now; see [Incremental Typing](#incremental-typing-rust) |
| Inline 2-slot `CompactTrie` | ✅ (12 B AoS) | ✅ (16 B AoS) | ✅ (SoA TypedArrays) | JS uses Structure-of-Arrays TypedArrays for zero GC pointer scanning |
| Flat `KramaMeta` + 3-byte shift-register context | ✅ | ✅ | ✅ | Portable across all 3 |
| Zero-cursor streaming fast paths + direct typing path | ✅ | ✅ | ✅ | Portable (UTF-8 in Rust/Go, UTF-16 `charCodeAt` + surrogate check in JS) |
| Prebuilt tables in `lipi_data.bin` (no JSON/gob decoding) | ✅ | ✅ | ❌ | Rust casts the file's sections in place after validating them once; Go decodes the same embedded `lipi_data.bin` directly with zero-copy strings; JS embeds the compact encoded data of all scripts (Brahmic block-offset strings + delta-encoded shared typing maps, decoded lazily per script on first use, no fetch or dynamic import) and builds its SoA tables per script |
| Padded `krama_text_blob` + 8-byte unaligned `u64` copy | ✅ | ❌ | ❌ | Rust-only (`unsafe` raw pointer write); Go/JS append slices/strings safely |
| `decode_utf8_unchecked` | ✅ | ❌ | ❌ | Rust `&str` guarantees valid UTF-8; Go uses inline ASCII check + `utf8.DecodeRuneInString` |
| `Cow::Borrowed` skip-copy on output replace rules | ✅ | N/A | N/A | Go and JS strings are already immutable references |
| Zero-copy `unsafe.String` on unshared output buffer | N/A | ✅ | N/A | Matches Go stdlib `strings.Builder.String()`, halving one-shot allocations (-84% bytes) |
| Synchronous cached-script lookup (skip `Promise.all`) | N/A | N/A | ✅ | Eliminates per-call `Promise.all` array + microtask hops on cached scripts |

### FFI & Binding Layer

Because the Rust core takes only ~11 ms on the whole corpus, binding overhead used to account for 50–70% of runtime in N-API, WASM, Kotlin, and Python. Each binding eliminates per-call string marshalling and allocations in its own way:

- **N-API (`lipilekhika/node`):** Passes integer script IDs instead of script strings, decodes JS strings via stack-buffered `napi_get_value_string_utf16` + Rust UTF-16→UTF-8 (bypassing V8's slower scalar `napi_get_value_string_utf8`), returns outputs via `napi_create_string_latin1` (ASCII) / stack-buffered `napi_create_string_utf16` (non-ASCII), batches array inputs in one native call (`transliterateManyById`), and sends typing keystrokes as a single `u32` code point writing counts into a reused `Uint32Array(2)`.
- **WASM (`lipilekhika/wasm`):** Passes integer script IDs and encodes plain inputs directly into a reused linear-memory scratch buffer (`TextEncoder.encodeInto` → `wasm_transliterate_buf` → `TextDecoder.decode`), cutting per-pass GC allocations by ~4.8× (`23.7 → 5.0 MB` p75) and compiled with `wasm-opt -O3`.
- **Python (PyO3):** Fast-paths `None`/empty options without constructing a `HashMap`, skips `allow_threads` GIL detach/reattach below 2,048 bytes, returns a frozen `TypingDiff` reusing an interned empty string, and passes single-char typing keys directly to `take_key_input_char`.
- **Kotlin (JVM/JNI):** Resolves script names to integer IDs in a cached ASCII-lowercase map on the JVM side, reads/writes Java UTF-16 strings through stack-buffered `GetStringRegion` + Rust UTF-16 transcoding (handling lone surrogates natively), and packs typing counts into a single `jlong` return.

---

## 6. LLVM PGO & What We Tested and Skipped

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

*(Earlier corpus had 8,879 cases vs 9,778 today after adding IAST/ITRANS/HK/SLP1.)*
