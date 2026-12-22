# Performance & Architecture Notes

Benchmarks, latency distributions (`p75` / `p99`), memory, load time and package sizes, and how the engines work, for Lipi Lekhika's three independent core engines (**Rust**, **Go**, **JavaScript/TypeScript**) and the Rust-backed bindings (**Python**, **WASM**, **N-API**, **Kotlin**, **Dart**).

> **Benchmark machine:** Intel Core i5-12450H (12 threads, up to 4.40 GHz, x86_64 Linux)  
> **Corpus:** Shared [`test_data`](./../test_data) suite: **9,778** transliteration cases (~2.41 MB UTF-8 input, median 228 B/case), **4,010** `Normal → others` key-by-key typing cases (~750k keystrokes), and **77** targeted typing cases.  
> **How to reproduce:** See [CONTRIBUTING.md#benchmarks](../CONTRIBUTING.md#benchmarks).  
> **Measuring small differences:** Rust timings move by up to ~3% with code layout alone (where the linker happens to place the hot loops), so confirm a gap of a few percent with cycle counts on a fixed workload (`perf stat -e cycles:u`), and compare more than one build.

---

## 1. Summary

### Transliteration (one pass over 9,778 cases, 2.41 MB)

All rows are standard release builds. The shipped N-API and Python binaries are built with LLVM PGO, which makes them another 4–5% faster on transliteration and 6–9% on typing (see [Section 6](#6-llvm-pgo--what-we-tested-and-skipped)).

| Implementation | Time | Throughput | Notes |
|---|---:|---:|---|
| **Rust (10 threads)** | **1.5 ms** | ~1.6 GB/s | Criterion mean |
| **Go (10 goroutines)** | **2.5 ms** | ~950 MB/s | `testing.B` avg |
| **Rust (1 thread)** | **5.4 ms** | ~450 MB/s | Criterion mean |
| **N-API, Node.js** *(Rust)* | **7.3 ms** | ~330 MB/s | mitata avg |
| **Kotlin** *(Rust/JNI, JVM)* | **7.9 ms** | ~305 MB/s | JUnit avg (2 × 10 passes, min `7.2 ms`) |
| **Go (1 thread)** | **8.6 ms** | ~280 MB/s | `testing.B` avg, 5.36 MB / 10.7k allocs |
| **Python** *(Rust/PyO3)* | **9.4 ms** | ~255 MB/s | pytest-benchmark mean |
| **Dart** *(Rust/FFI, Dart VM)* | **9.8 ms** | ~245 MB/s | Avg of 20 passes after the first, min `9.3 ms` |
| **WASM, Node.js** *(Rust)* | **10.1 ms** | ~240 MB/s | mitata avg |
| **N-API, Bun** *(Rust)* | **10.1 ms** | ~240 MB/s | mitata avg |
| **WASM, Bun** *(Rust)* | **12.0 ms** | ~200 MB/s | mitata avg |
| **JavaScript, Bun** | **13.7 ms** | ~176 MB/s | mitata avg |
| **JavaScript, Node.js** | **18.0 ms** | ~134 MB/s | mitata avg |

### Key-by-Key Typing (4,010 `Normal` cases, ~750k keystrokes)

| Implementation | Time | Notes |
|---|---:|---|
| **Rust** | **20.9 ms** | Criterion mean (~28 ns/keystroke; `18.2 ms` with PGO) |
| **Go** | **52.7 ms** | `testing.B` avg |
| **N-API, Node.js** *(Rust)* | **84.0 ms** | mitata avg |
| **Kotlin** *(Rust/JNI, JVM)* | **85.8 ms** | JUnit avg (2 × 10 passes, min `76.2 ms`) |
| **Dart** *(Rust/FFI, Dart VM)* | **90.0 ms** | Avg of 20 passes after the first, min `86.9 ms` |
| **Python** *(Rust/PyO3)* | **123.4 ms** | pytest-benchmark mean |
| **JavaScript, Node.js** | **144.3 ms** | mitata avg |
| **N-API, Bun** *(Rust)* | **156.7 ms** | mitata avg |
| **JavaScript, Bun** | **158.3 ms** | mitata avg |

**Which JS engine to use:** pure JS is synchronous, has nothing to load and is the smallest, so it is the default choice, and at 130–180 MB/s fast enough for almost everything. For more, N-API is the fastest on Node.js (about 2.5× JS on transliteration, 1.7× on typing). WASM is about 1.8× JS on Node.js, and 1.1–1.2× on Bun and in browsers, where the strings are copied in a slower way (no `Buffer`).

---

## 2. Latency Distributions (`min`, `avg`, `p75`, `p99`) & Memory

### Transliteration (`transliteration_all_cases`, 9,778 cases)

| Runtime / Suite | Avg | Min | p75 | p99 | Memory / Allocs per pass |
|---|---:|---:|---:|---:|---|
| Rust (Criterion) | 5.38 ms | 5.33 ms *(CI lo)* | — | 5.43 ms *(CI hi)* | ~1 output `String`/call |
| N-API, Node.js (mitata) | 7.28 ms | 6.99 ms | 7.24 ms | 9.43 ms | 6.55 MB p75 |
| Kotlin, JVM/JNI (JUnit, 2 × 10 passes) | 7.89 ms | 7.24 ms | — | — | Stack-buffered UTF-16 JNI |
| Go (`testing.B`) | 8.55 ms | 8.44 ms | — | 8.73 ms *(max)* | 5.36 MB, 10,671 allocs |
| Python (pytest-benchmark) | 9.37 ms | 8.93 ms | 9.39 ms *(med)* | — | IQR 0.65 ms |
| Dart VM (20 passes) | 9.76 ms | 9.34 ms | — | — | First pass (JIT) `22 ms` |
| WASM, Node.js (mitata) | 10.1 ms | 9.83 ms | 10.10 ms | 10.70 ms | 6.19 MB p75 |
| N-API, Bun (mitata) | 10.1 ms | 9.57 ms | 10.39 ms | 11.10 ms | 1.49 MB p75 |
| WASM, Bun (mitata) | 12.0 ms | 11.48 ms | 12.32 ms | 13.37 ms | 2.00 MB p75 |
| JS, Bun (mitata) | 13.7 ms | 13.05 ms | 13.78 ms | 14.41 ms | 2.77 MB p75 |
| JS, Node.js (mitata) | 18.0 ms | 17.67 ms | 18.03 ms | 18.69 ms | 5.09 MB p75 |

### Typing (`typing_emulation_normal_to_others` & `typing_cases`)

| Runtime / Suite | `normal_to_others` Avg (p75 / p99) | `typing_cases` Avg (p75 / p99) | Memory / Allocs (`normal_to_others`) |
|---|---|---|---|
| Rust (Criterion) | 20.9 ms *(20.7–21.2 ms CI)* | 47.0 µs | Checkpointed resume, reused output buffer |
| Go (`testing.B`) | 52.7 ms *(52.1–53.7 ms)* | 125 µs | 8.33 MB, 439k allocs |
| N-API, Node.js (mitata) | 84.0 ms *(82.5 / 83.2 ms)* | 325 µs *(313 / 552 µs)* | 22.2 MB p75 |
| Kotlin, JVM/JNI (JUnit) | 85.8 ms *(min 76.2 ms)* | — | Whole diff in one `jlong` |
| Dart VM (20 passes) | 90.0 ms *(min 86.9 ms)* | — | Whole diff in one `int` |
| Python (pytest-benchmark) | 123.4 ms *(med 125.2 ms, min 119.7 ms)* | 244 µs | |
| JS, Node.js (mitata) | 144.3 ms *(142.7 / 142.9 ms)* | 272 µs *(264 / 681 µs)* | 9.43 MB p75 |
| N-API, Bun (mitata) | 156.7 ms *(160.0 / 164.3 ms)* | 406 µs *(405 / 603 µs)* | 10.9 MB p75 |
| JS, Bun (mitata) | 158.3 ms *(161.6 / 163.0 ms)* | 278 µs *(285 / 387 µs)* | 7.43 MB p75 |

---

## 3. Per-Category Breakdown

The corpus by workload: the best pass of 60–100 per category, standard release builds. (The best pass, not the average of the tables above, which also have the garbage collection of a longer run.) *`Other`: Normal, Romanized, IAST, ITRANS, Harvard-Kyoto, SLP1.*

| Category | Cases (UTF-8) | Rust | Go | JS Node | JS Bun | WASM Node | N-API Node |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Brahmic → Brahmic** | 3,946 (1,279 KB) | **1.40 ms** (914 MB/s) | 2.32 ms | 4.06 ms | 3.16 ms | 3.19 ms | 2.20 ms |
| **Other → Brahmic** | 3,601 (508 KB) | **2.29 ms** (222 MB/s) | 4.01 ms | 5.88 ms | 5.02 ms | 4.45 ms | 3.23 ms |
| **Brahmic → Other** | 1,526 (494 KB) | **0.68 ms** (726 MB/s) | 0.96 ms | 2.20 ms | 1.76 ms | 1.39 ms | 1.01 ms |
| **Other → Other** | 226 (31 KB) | **0.07 ms** (440 MB/s) | 0.19 ms | 0.32 ms | 0.24 ms | 0.21 ms | 0.13 ms |
| **Tamil-Extended** *(from or to)* | 448 (100 KB) | **0.48 ms** (208 MB/s) | 0.74 ms | 1.01 ms | 0.87 ms | 0.88 ms | 0.58 ms |
| **Custom options** *(generic path)* | 31 (0.8 KB) | **0.01 ms** (60 MB/s) | 0.05 ms | 0.24 ms | 0.18 ms | 0.08 ms | 0.05 ms |

- **WASM is ahead of pure JS in every category on Node.js now**, it no longer converts the texts to UTF-8 and back (on Bun `Brahmic → Brahmic` is level). The same calls take 1.4–1.6× as long as through N-API, which also copies both strings: that is what WASM costs against native code, compiling it for speed instead of size gains only 3%.
- **Tamil-Extended is no longer a slow case.** Going *to* it takes the fast paths (a sign written after a superscript is moved in front of it), which made it 1.9× faster in Rust, 6.9× in JS and about 4× in Go. Only going *from* it takes the generic path.

---

## 4. Load Time, Memory & Package Size

### Rust (and every binding built on it)

The Rust core reads its script data **in place**. `lipi_data.bin` holds every lookup table in the layout the engine uses: combined char tables, compact trie entries, hash tables, krama metadata and the custom option rules. It is embedded 8-byte aligned, validated once on first use, and the engine borrows `&'static` slices straight from it, so nothing is decoded. The format is described in [`lipi_data_bin.ts`](../lipi_script_data/src/lipi_data_bin.ts), which writes the file.

| All 24 scripts | |
|---|---:|
| Heap allocations on the first call (`namaste`, Normal → Devanagari) | 8 (19 KB) |
| Live heap after using every script as source and target | 86 KB |
| First call, native (cold process, includes validating the whole file) | ~0.1 ms |

The validation checks the header, section bounds, UTF-8, enum bytes, every index and every hash table. The engine's unchecked reads rely on it. Two tables of a script are built, each on its first use: the action table (1 KB, as the source) and the records of its kramas (2–3 KB per encoding, as the target), see [Section 5](#5-how-the-engine-works-under-the-hood).

### WASM

The WASM module does not embed `lipi_data.bin`: it is built with the `compact-data` feature of the crate, which embeds `script_data.txt` (15 KB, the same encoding as the JS package) and builds the tables of a script on its first use. The tables take a few KB per script and are never freed. In Node.js: instantiate ~0.7–1.3 ms, first call ~2 ms (`~4 ms` with `lipi_data.bin`, which was validated as a whole).

### Go and JS

- **Go** embeds the same `lipi_data.bin` v4 (`84 KB` / `81.8 KiB`) directly as a `string` (`//go:embed`, zero GC pointers) and validates/decodes it once via `sync.Once` without `encoding/gob` or `reflect`:
  - **First call (cold process, all 24 scripts loaded):** `0.15–0.22 ms` (**~16× faster** than `2.4–3.6 ms` with `.gob`), `199 KB` allocated (**−92%** vs `2.60 MB`), `118` allocations (**−99.4%** vs `19,909`).
  - The tables of the fast paths (6.5 KB per script) are made on the first use of a script: about 160 KB for all 24.
- **JS** embeds the data of all scripts in a compact encoded form (`16 KB`, `6.2 KB` gzipped) and builds the tables of a script on its first use:
  - **Heap of all 24 scripts and typing maps, built:** ~1.8 MB in Node.js (scripts are only built when used).
  - **First call (Node.js):** ~1.8 ms, a further script ~0.3 ms, all 24 scripts ~4 ms.
  - **Why not pre-serialize in JS too?** Shipping the tables would grow the npm bundle by several times. The tables are cheap to compute from L1-resident data in microseconds. Rust and Go both embed the prebuilt `lipi_data.bin` directly.

### Package Size

Gzip is `gzip -9`, brotli `brotli -q 11`, the WASM built by `packages/js/wasm/gen_wasm.sh` (with `wasm-opt -O3`).

| Artifact | Raw | Gzip | Brotli |
|---|---:|---:|---:|
| `lipi_data.bin` (embedded in Rust & Go builds) | **84 KB** | **29 KB** | **21 KB** |
| **WASM** (`lipilekhika.wasm`) | **72 KB** | **33 KB** | **28 KB** |
| ↳ code section | 53 KB | 24 KB | 21 KB |
| ↳ data section (mostly `script_data.txt`) | 18 KB | 8 KB | 6 KB |
| WASM as base64 in the npm package (`bind-*.js`) | **97 KB** | **44 KB** | **38 KB** |
| **UMD bundle** (`lipilekhika.umd.js`, with the data of all scripts) | **51 KB** | **20 KB** | **17 KB** |
| ↳ JS script data (24 scripts + 7 shared typing maps) | 16 KB | 6 KB | 5 KB |
| N-API `.node` (linux-x64, stripped) | **877 KB** | **356 KB** | 293 KB |
| npm package (with one native binary) | **1.5 MB** unpacked | **592 KB** tarball | |
| Python extension `.so` (linux-x64, stripped, without PGO) | 751 KB | | |
| Native Rust binary (stripped, minimal program) | 565 KB | | |
| Native Go binary (stripped, minimal program) | **1.92 MB** | | |

- **The WASM is a third of its size before (`192 → 72 KB`, `76 → 33 KB` gzipped) and 2.6× faster.** The compact script data replaced `lipi_data.bin` (−77 KB), the crate is `no_std` with a 1 KB allocator and a panic handler that traps (no `std`, no formatting), its only entry takes numbers (the texts go through two buffers), and it is compiled with `opt-level = "z"` + `wasm-opt -O3`, about 3% slower and 10 KB smaller than `"s"`.
- **Prefer the `.wasm` file to the base64 copy where you can.** It is 33 KB gzipped instead of 44 KB, cached on its own and compiled while it downloads. `lipilekhika/wasm` picks it automatically in browsers, Workers and Edge (see the WASM docs).

---

## 5. How the Engine Works Under the Hood

Shared algorithmic & data-layout techniques power the three engines (in brackets what each gave when it was added):

0. **Action table of the usual characters** *(transliteration in about half the time)*  
   Most of a text is characters that are read on their own and written as one krama. Whether that is so for a character depends on its lookup, the map entry it starts, the kind of its krama and the character after it. All of it is one `u32` per character of the script (`usual_chars.rs`, `usual_chars.ts`, `fast_data.go`): the krama to write, the two characters that could continue it to a longer text, and flags (ends the syllable, is a vyanjana, is copied, needs the general step). The loop loads that number, checks the next character against it and writes the krama. Everything the table can not say goes to the general step, which is always right.
1. **Zero-cursor streaming fast paths** *(~55–65%)*  
   Over 95% of calls have no custom rules, aren't from Tamil-Extended, and don't use Sinhala conjunct-enabling ZWJ. Mode-specialized streaming loops (`Brahmic → Brahmic`, `Other → Brahmic` [one-shot & typing], `Brahmic → Other`, `Other → Other`, all of them also with Tamil-Extended as the target) scan input directly without pre-building a cursor table, piece-offset array, or per-call context object. Differential parity tests in all three languages verify they match the generic path identically.
2. **Combined single-lookup `CharIndexTable` + inline primary Unicode block** *(~15–20%)*  
   80–97% of Brahmic characters are not keys of Step 1 (`text_to_krama_map`) and are read in Step 2 (`krama_text_arr`). One `u16` lookup table encodes skip chars, Step 1 map starts and Step 2 direct krama indices together, so a character takes one lookup instead of three. The script's most-populated 128-codepoint block is looked at first (no block-search loop on the hot path).
3. **Inline 2-slot `CompactTrie`** *(~15–20%)*  
   Across all 24 scripts, **99.93%** of multi-character transition checks have only 1 or 2 possible next characters. Storing two inline `(char, target_index)` pairs plus an overflow table eliminates substring slicing and hash-map lookups on every step of multi-char tokens (`kh`, `Sh`, `kSha`, `RRi`, …).
4. **Flat `KramaMeta`** *(~5–10%)*  
   Flattens `krama_text_arr → list_ref → list → type / mAtrA_krama_ref` plus halant/nuqta checks into dense per-krama integer arrays and bitflags — no pointer chasing or string comparisons on the hot path. In Rust and Go the start of the text (8 units) is in the same record as the flags, so a krama is one cache line to read, not one for each.
5. **Packed 3-byte shift-register `PrevContext`**  
   Context tracking only ever inspects the last 3 items' `ListKind` (3 bits) and whether an item was a nuqta (1 bit). Packing the entire 3-slot window into a single 32-bit integer (`(state << 8) & 0x00FFFFFF | tag`) keeps it in one CPU register.

### Output Without Branches (Rust, Go) and Without Ropes (JS)

- **Rust and Go:** the output is a pointer and a length in registers (a `&mut String` that is passed to a call has to live in memory). Room for the texts of a step is made once at its start, each text is then one 8-byte store (16 bytes in UTF-16), of which only the length of the text is kept. A halant or inherent vowel that depends on the item before is always stored, only the length added for it depends on the condition: branch misses in Rust went down to 40% of what they were.
- **JS:** the units are written to one `Uint16Array` that every call reuses, made into a string once at the end (`Buffer.toString('utf16le')` in Node.js / Bun / Deno, `TextDecoder`, or `String.fromCharCode` for short texts). `out += piece` makes a rope node per piece, and the engine walks all of them when the string is first read.
- **JS, what V8 needs to keep the loop in registers:** the constants of the loop are literals or locals (a module variable that the bundler did not inline is a memory load, and makes the values computed with it tagged), and the array is a `const` of the loop, which grows outside of it.

### UTF-8 and UTF-16 From One Source (Rust)

The strings of JavaScript, Java and Dart are UTF-16. Converting a text to UTF-8 for the engine and the result back took longer than transliterating it. The loops of the Rust engine are generic over an `Encoding` (`encoding.rs`): how a character is read, and what a krama text looks like. `transliterate` is the UTF-8 copy of them, `transliterate_utf16` the UTF-16 one, and a program only contains the ones it calls. The WASM, N-API, Python, Kotlin and Dart bindings all use UTF-16. The generic path (custom options, from Tamil-Extended) exists in UTF-8 only, a UTF-16 text is converted for it.

### Incremental Typing

Typing used to transliterate the whole pending word again on every key, so a word of `n` keys cost `O(n²)`. The typing context now saves a checkpoint `(input position, output length, PrevContext)` just before the last token that a later key can still change, and resumes from it, so each key costs about the same whatever the word length. The diff against the previous output compares 8 bytes at a time in Rust (`u64` XOR + `trailing_zeros`), and `emulate_typing` borrows the added text instead of allocating a `String` per key. This took Rust typing from `57.3 ms` to `25.6 ms` (**−55%**), and every binding with it (Kotlin `154 → 119 ms`, Python `168 → 136 ms`, N-API Node `166 → 143 ms`). It was a large part of `344 → 148 ms` in JS and of `132 → 53 ms` in Go. Tests check every key of the corpus (Go: random keys) against a full re-transliteration, including option changes mid-word.

### Language-Specific Wins (and What Didn't Port)

| Technique | Rust | Go | JS / TS | Why |
|---|:---:|:---:|:---:|---|
| Action table of the usual characters | ✅ | ✅ | ✅ | Portable. Rust and Go read three bytes as one number, a mask checks that they are a character of the script's block |
| Combined `CharIndexTable` + inline primary block | ✅ | ✅ | ✅ | Portable (`[u16; 128]` / `[128]uint16` / `Uint16Array`) |
| Brahmic-first char lookup + `0xE0` 3-byte UTF-8 decode | ✅ | ✅ | N/A | The script's primary block comes before the ASCII table, and the 3-byte Indic range (all `0xE0 …`) is decoded in one branch. JS strings need no decoding |
| `Other → Other` and Tamil-Extended target streaming fast paths | ✅ | ✅ | ✅ | Portable |
| Checkpointed incremental typing | ✅ | ✅ | ✅ | Portable, see [Incremental Typing](#incremental-typing) (the diff compares 8 bytes at a time in Rust) |
| UTF-16 fast paths | ✅ | N/A | (always) | For the bindings, see [above](#utf-8-and-utf-16-from-one-source-rust). Go strings are UTF-8 |
| Inline 2-slot `CompactTrie` | ✅ (12 B AoS) | ✅ (16 B AoS) | (in the action table) | The usual loop of JS has the two characters and their targets in its table, the general step searches short arrays |
| Flat `KramaMeta` + 3-byte shift-register context | ✅ | ✅ | ✅ | Portable across all 3 |
| Zero-cursor streaming fast paths + direct typing path | ✅ | ✅ | ✅ | Portable (UTF-8 in Rust/Go, UTF-16 `charCodeAt` + surrogate check in JS) |
| Prebuilt tables in `lipi_data.bin` (no JSON/gob decoding) | ✅ | ✅ | ❌ | Rust casts the file's sections in place after validating them once; Go decodes the same embedded `lipi_data.bin` directly with zero-copy strings; JS embeds compact encoded data for all scripts (Brahmic block-offset strings + delta-encoded shared typing maps, decoded lazily on first use with no fetch or dynamic import) and builds its tables per script |
| Krama texts written with one 8-byte store | ✅ | ✅ | ❌ | Rust and Go write through a pointer (`unsafe`) into room made before; a JS typed array has no store of 4 units |
| `decode_utf8_unchecked` | ✅ | ❌ | ❌ | Rust `&str` guarantees valid UTF-8; a Go string may not, so its loops check the bytes and leave invalid ones to `utf8.DecodeRuneInString` |
| `Cow::Borrowed` skip-copy on output replace rules | ✅ | N/A | N/A | Go and JS strings are already immutable references |
| Zero-copy `unsafe.String` on unshared output buffer | N/A | ✅ | N/A | Matches Go stdlib `strings.Builder.String()`, halving one-shot allocations (-84% bytes) |
| Synchronous cached-script lookup (skip `Promise.all`) | N/A | N/A | ✅ | Eliminates per-call `Promise.all` array + microtask hops on cached scripts |

### FFI & Binding Layer

The Rust core takes only ~5.4 ms on the whole corpus (`0.55 µs` per text) and `28 ns` per key, so what a binding adds matters as much as the engine: it is still 2 ms (N-API on Node.js) to 4 ms (Python, Dart) of a pass, and most of the time of a key. Every binding works with the UTF-16 texts of the engine:

- **N-API (`lipilekhika/node`):** Passes integer script IDs instead of script strings, reads and writes the UTF-16 of the JS strings through a stack buffer (`napi_get_value_string_utf16`, `napi_create_string_utf16`, or `…_latin1` for an ASCII result) and batches array inputs in one native call (`transliterateManyById`). A typing key is a `u32` code point. The native side writes its diff (what to delete, and the added text, up to 8 units) to one `Uint32Array` shared by all contexts, and JS makes the string: that is faster than `napi_create_string`. A context is a number, not a class instance: unwrapping an instance (`napi_unwrap`) took longer than the key.
- **WASM (`lipilekhika/wasm`):** One entry point that takes four numbers (length, script IDs, options). The two texts are UTF-16 buffers in the linear memory. In Node.js, Bun and Deno a `Buffer` over the memory copies the strings (`ucs2Write`, `ucs2Slice`), browsers write the units in a loop and read the result with a `TextDecoder('utf-16le')`. No string conversion of `wasm-bindgen` is used, an array is a call per item.
- **Python (PyO3):** Reads a `str` with `PyUnicode_AsUCS4` and makes the result with `PyUnicode_DecodeUTF16` (both in the stable ABI; `61` instead of `274 ns` for a usual result with the UTF-8 decoder). The input keeps no cached UTF-8 copy. Fast-paths `None`/empty options without constructing a `HashMap`, skips `allow_threads` GIL detach/reattach for short texts, returns a frozen `TypingDiff` reusing an interned empty string, and passes single-char typing keys directly to the engine.
- **Kotlin (JVM/JNI):** Resolves script names to integer IDs in a cached ASCII-lowercase map on the JVM side and copies the UTF-16 of Java strings through a stack buffer (`GetStringRegion`, `NewString`). A typing key returns one `jlong` with the whole diff (up to two units of text, its length, what to delete, the context length), Kotlin makes the `String` from it; longer texts take a second call.
- **Dart (`dart:ffi`):** A plain transliteration and the keys of a typing context are C functions called with `dart:ffi` (leaf calls, UTF-16 buffers of the isolate, a typing diff in one number like in Kotlin). `flutter_rust_bridge` serializes the arguments and results of each call to a message in UTF-8, which took about 10× as long as the transliteration or key itself. It still has the rest of the API (custom options, script lists, typing data).

---

## 6. LLVM PGO & What We Tested and Skipped

### LLVM Profile-Guided Optimization (PGO)

Shipped native **N-API** (`release_js.yml`, all 9 targets) and **Python** (`release_python.yml`, all wheel targets) release binaries are compiled with IR-level LLVM PGO (`-Cprofile-generate` → `llvm-profdata merge` → `-Cprofile-use`), trained on the shared corpus. Measured back-to-back on P-core 0 (`taskset -c 0`, `./scripts/bench-pgo.sh`):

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
- **A faster optimization level for WASM:** `opt-level` `"s"`, `2` and `3` are only about 3% faster than `"z"` and 10–30 KB larger.
- **Following tokens of several characters in the usual loop of Rust**, as JS does: no gain, the general step is cheap enough there.
- **Python:** a free list for `TypingDiff` objects, a cache of the diff strings, and `PyUnicode_DecodeUTF32` for the scripts outside the BMP: no measurable gain, or a slower usual case.
- **JS: reading the input from a typed array** (`Buffer` / `TextEncoder`) instead of `charCodeAt`: faster on Node.js only for strings which V8 does not have as one piece (slices, concatenations), no gain for the others and on Bun, about 6% slower in browsers.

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
| UTF-16 engine, direct calls in the bindings, Go fast paths | **5.4 ms** *(5.1 PGO)* | 18.0 ms | **7.3 ms** *(7.0 PGO)* | No UTF-8 conversion for UTF-16 languages: N-API `12.2 → 7.3 ms`, WASM `16.4 → 10.1 ms`, Kotlin `12.6 → 7.9 ms`, Python `10.9 → 9.4 ms`. Dart calls C functions instead of `flutter_rust_bridge` (`38 → 9.8 ms`, typing `773 → 90 ms`), N-API typing `140 → 84 ms`. Go got the action tables and checkpoints: `24.1 → 8.6 ms`, typing `132 → 53 ms` |

*(Earlier corpus had 8,879 cases vs 9,778 today after adding IAST/ITRANS/HK/SLP1.)*
