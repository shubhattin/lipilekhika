# Performance & Architecture Notes

Benchmarks, latency distributions (`p75` / `p99`), memory, load time and package sizes, and how the engines work, for Lipi Lekhika's three independent core engines (**Rust**, **Go**, **JavaScript/TypeScript**) and the Rust-backed bindings (**Python**, **WASM**, **N-API**, **Kotlin**, **Dart**).

> **Benchmark machine:** Intel Core i5-12450H (12 threads, up to 4.40 GHz, x86_64 Linux)  
> **Corpus:** Shared [`test_data`](./../test_data) suite: **9,778** transliteration cases (~2.41 MB UTF-8 input, median 228 B/case), **4,010** `Normal → others` key-by-key typing cases (~750k keystrokes), and **77** targeted typing cases.  
> **How to reproduce:** See [CONTRIBUTING.md#benchmarks](../CONTRIBUTING.md#benchmarks).  
> **Measuring small differences:** Rust timings move by up to ~3% with code layout alone (where the linker happens to place the hot loops), so confirm a gap of a few percent with cycle counts on a fixed workload (`perf stat -e cycles:u`), and compare more than one build.

---

## 1. Summary

### Transliteration (one pass over 9,778 cases, 2.41 MB)

Shipped package builds are shown (LLVM PGO for the N-API release binaries; standard release builds for the others, see [Section 6](#6-llvm-pgo--what-we-tested-and-skipped)).

| Implementation | Time | Throughput | Notes |
|---|---:|---:|---|
| **Rust (10 threads)** | **1.5 ms** | ~1.6 GB/s | Criterion mean |
| **Rust (1 thread)** | **5.6 ms** | ~430 MB/s | Criterion mean |
| **Go (10 goroutines)** | **6.2 ms** | ~389 MB/s | `testing.B` avg, 7.96 MB / 22.1k allocs |
| **Python** *(Rust/PyO3)* | **10.9 ms** | ~221 MB/s | pytest-benchmark mean, without PGO |
| **N-API, Node.js** *(Rust, PGO)* | **12.0 ms** | ~201 MB/s | mitata avg (`12.3 ms` without PGO) |
| **JavaScript, Bun** | **13.9 ms** | ~173 MB/s | mitata avg |
| **N-API, Bun** *(Rust)* | **15.1 ms** | ~160 MB/s | mitata avg, without PGO |
| **WASM, Node.js** *(Rust)* | **16.4 ms** | ~147 MB/s | mitata avg |
| **WASM, Bun** *(Rust)* | **17.5 ms** | ~138 MB/s | mitata avg |
| **JavaScript, Node.js** | **18.1 ms** | ~133 MB/s | mitata avg |
| **Kotlin** *(Rust/JNI, JVM)* † | **18.6 ms** | ~130 MB/s | JUnit avg (10 passes, min `17.7 ms`) |
| **Go (1 thread)** | **24.1 ms** | ~100 MB/s | 7.96 MB / 22.1k allocs per pass |

### Key-by-Key Typing (4,010 `Normal` cases, ~750k keystrokes)

| Implementation | Time | Notes |
|---|---:|---|
| **Rust** | **20.9 ms** | Criterion mean (~28 ns/keystroke; `18.2 ms` with PGO) |
| **Kotlin** *(Rust/JNI, JVM)* † | **118.8 ms** | JUnit avg (10 passes, min `111.2 ms`) |
| **Python** *(Rust/PyO3)* | **126.4 ms** | pytest-benchmark mean, without PGO |
| **Go** | **132.5 ms** | `testing.B` avg |
| **N-API, Node.js** *(Rust, PGO)* | **136.8 ms** | mitata avg (`146.5 ms` without PGO) |
| **JavaScript, Node.js** | **147.5 ms** | mitata avg |
| **JavaScript, Bun** | **155.7 ms** | mitata avg |
| **N-API, Bun** *(Rust)* | **167.7 ms** | mitata avg, without PGO |

† Not measured again since the Rust core got about twice as fast on transliteration (see the last row of the [history](#7-history)). *Dart (FFI) wraps the same Rust core (not measured in these tables).*

**Which JS engine to use:** pure JS, WASM and N-API are now within about 1.5× of each other on transliteration, and typing takes about the same in JS as through N-API (a key is so little work that most of its time is the call into the native module). Pure JS is synchronous and the smallest to load, so it is the default choice; N-API is the fastest on Node.js.

---

## 2. Latency Distributions (`min`, `avg`, `p75`, `p99`) & Memory

### Transliteration (`transliteration_all_cases`, 9,778 cases)

| Runtime / Suite | Avg | Min | p75 | p99 | Memory / Allocs per pass |
|---|---:|---:|---:|---:|---|
| Rust (Criterion) | 5.60 ms | 5.60 ms *(CI lo)* | — | 5.61 ms *(CI hi)* | ~1 output `String`/call |
| Python (pytest-benchmark) | 10.90 ms | 10.74 ms | 10.88 ms *(med)* | — | IQR 0.18 ms |
| N-API, Node.js (mitata) | 12.21 ms | 11.86 ms | 12.17 ms | 14.01 ms | 6.55 MB p75 |
| JS, Bun (mitata) | 13.90 ms | 13.08 ms | 14.32 ms | 15.40 ms | 2.81 MB p75 |
| N-API, Bun (mitata) | 15.05 ms | 14.49 ms | 15.27 ms | 16.04 ms | 2.56 MB p75 |
| WASM, Node.js (mitata) | 16.41 ms | 16.12 ms | 16.44 ms | 17.20 ms | 7.30 MB p75 |
| WASM, Bun (mitata) | 17.54 ms | 16.81 ms | 17.91 ms | 18.47 ms | 3.00 MB p75 |
| JS, Node.js (mitata) | 18.14 ms | 17.85 ms | 18.18 ms | 18.44 ms | 5.09 MB p75 |
| Kotlin, JVM/JNI (JUnit, 10 passes) † | 18.57 ms | 17.69 ms | — | — | Stack-buffered UTF-16 JNI |
| Go (`testing.B`, 3 runs) | 24.14 ms | 23.85 ms | 24.20 ms *(med)* | 24.38 ms *(max)* | 7.96 MB, 22,107 allocs |

### Typing (`typing_emulation_normal_to_others` & `typing_cases`)

| Runtime / Suite | `normal_to_others` Avg (p75 / p99) | `typing_cases` Avg (p75 / p99) | Memory / Allocs (`normal_to_others`) |
|---|---|---|---|
| Rust (Criterion) | 20.87 ms *(20.82–20.95 ms CI)* | 49.0 µs *(48.98–49.05 µs CI)* | Checkpointed resume, reused output buffer |
| Kotlin, JVM/JNI (JUnit) † | 118.8 ms *(min 111.2 ms)* | — | Packed `jlong` counts + `jchar` input |
| Python (pytest-benchmark) | 126.4 ms *(med 128.0 ms, min 122.9 ms)* | 254 µs *(med 253 µs)* | |
| Go (`testing.B`) | 132.5 ms *(132.0–133.3 ms)* | 219 µs *(217–223 µs)* | 24.2 MB, 1.54M allocs |
| N-API, Node.js (mitata) | 140.5 ms *(139.1 / 142.9 ms)* | 428 µs *(388 µs / 2.46 ms)* | 4.70 MB p75 |
| JS, Node.js (mitata) | 147.5 ms *(145.9 / 147.1 ms)* | 280 µs *(271 / 681 µs)* | 9.43 MB p75 |
| JS, Bun (mitata) | 155.7 ms *(156.9 / 157.4 ms)* | 282 µs *(287 / 434 µs)* | 4.24 MB p75 |
| N-API, Bun (mitata) | 167.7 ms *(169.5 / 170.5 ms)* | 458 µs *(456 / 577 µs)* | 6.90 MB p75 |

N-API and Python are the standard release builds here, without the PGO of the shipped N-API and Python binaries.

---

## 3. Per-Category Breakdown

The corpus by workload: the best pass of 60–100 per category, standard release builds. (The best pass, not the average of the tables above, which also have the garbage collection of a longer run.) *`Other`: Normal, Romanized, IAST, ITRANS, Harvard-Kyoto, SLP1.*

| Category | Cases (UTF-8) | Rust | JS Node | JS Bun | WASM Node | N-API Node |
|---|---:|---:|---:|---:|---:|---:|
| **Brahmic → Brahmic** | 3,946 (1,279 KB) | **1.48 ms** (866 MB/s) | 3.94 ms | 3.05 ms | 5.62 ms | 4.37 ms |
| **Other → Brahmic** | 3,601 (508 KB) | **2.39 ms** (212 MB/s) | 5.83 ms | 5.07 ms | 6.97 ms | 4.84 ms |
| **Brahmic → Other** | 1,526 (494 KB) | **0.69 ms** (713 MB/s) | 2.13 ms | 1.69 ms | 1.79 ms | 1.58 ms |
| **Other → Other** | 226 (31 KB) | **0.16 ms** (193 MB/s) | 0.31 ms | 0.25 ms | 0.37 ms | 0.32 ms |
| **Tamil-Extended** *(from or to)* | 448 (100 KB) | **0.53 ms** (188 MB/s) | 0.99 ms | 0.88 ms | 1.26 ms | 0.87 ms |
| **Custom options** *(generic path)* | 31 (0.8 KB) | **0.01 ms** (60 MB/s) | 0.19 ms | 0.18 ms | 0.07 ms | 0.05 ms |

- **Pure JS beats WASM where both sides are UTF-16 strings anyway** (`Brahmic → Brahmic`, `Other → …`): WASM has to encode the input to UTF-8 and decode the output. WASM is ahead on `Brahmic → Other`, where the output is short and mostly ASCII.
- **Tamil-Extended is no longer a slow case.** Going *to* it takes the fast paths (a sign written after a superscript is moved in front of it), which made it 1.9× faster in Rust and 6.9× in JS. Only going *from* it takes the generic path.

---

## 4. Load Time, Memory & Package Size

### Rust (and every binding built on it)

The Rust core reads its script data **in place**. `lipi_data.bin` holds every lookup table in the layout the engine uses: combined char tables, compact trie entries, hash tables, krama metadata and the custom option rules. It is embedded 8-byte aligned, validated once on first use, and the engine borrows `&'static` slices straight from it, so nothing is decoded and nothing is built per script. The format is described in [`lipi_data_bin.ts`](../lipi_script_data/src/lipi_data_bin.ts), which writes the file.

| All 24 scripts | |
|---|---:|
| Heap allocations on the first call (`namaste`, Normal → Devanagari) | 5 (17 KB) |
| Live heap after loading every script | 19 KB |
| First call, native (cold process, includes validating the whole file) | ~0.1 ms |

The validation checks the header, section bounds, UTF-8, enum bytes, every index and every hash table. The engine's unchecked reads rely on it. The one table that is built is the action table of a script (1 KB, on its first use as the source, see [Section 5](#5-how-the-engine-works-under-the-hood)).

### WASM

The WASM module does not embed `lipi_data.bin`: it is built with the `compact-data` feature of the crate, which embeds `script_data.txt` (15 KB, the same encoding as the JS package) and builds the tables of a script on its first use. The tables take a few KB per script and are never freed. In Node.js: instantiate ~0.7–1.3 ms, first call ~2 ms (`~4 ms` with `lipi_data.bin`, which was validated as a whole).

### Go and JS

- **Go** embeds the same `lipi_data.bin` v4 (`84 KB` / `81.8 KiB`) directly as a `string` (`//go:embed`, zero GC pointers) and validates/decodes it once via `sync.Once` without `encoding/gob` or `reflect`:
  - **First call (cold process, all 24 scripts loaded):** `0.13–0.19 ms` (**~16× faster** than `2.4–3.6 ms` with `.gob`), `177 KB` heap delta (**−93%** vs `2.60 MB`), `103` allocations (**−99.5%** vs `19,909`).
- **JS** embeds the data of all scripts in a compact encoded form (`16 KB`, `6.2 KB` gzipped) and builds the tables of a script on its first use:
  - **Heap of all 24 scripts and typing maps, built:** ~1.8 MB in Node.js (scripts are only built when used).
  - **First call (Node.js):** ~1.8 ms, a further script ~0.3 ms, all 24 scripts ~4 ms.
  - **Why not pre-serialize in JS too?** Shipping the tables would grow the npm bundle by several times. The tables are cheap to compute from L1-resident data in microseconds. Rust and Go both embed the prebuilt `lipi_data.bin` directly.

### Package Size

Gzip is `gzip -9`, brotli `brotli -q 11`, the WASM built by `packages/js/wasm/gen_wasm.sh` (with `wasm-opt -O3`).

| Artifact | Raw | Gzip | Brotli |
|---|---:|---:|---:|
| `lipi_data.bin` (embedded in Rust & Go builds) | **84 KB** | **29 KB** | **21 KB** |
| **WASM** (`lipilekhika.wasm`) | **67 KB** | **31 KB** | **26 KB** |
| ↳ code section | 49 KB | 22 KB | 20 KB |
| ↳ data section (mostly `script_data.txt`) | 18 KB | 8 KB | 6 KB |
| WASM as base64 in the npm package (`bind-*.js`) | **90 KB** | **41 KB** | **36 KB** |
| **UMD bundle** (`lipilekhika.umd.js`, with the data of all scripts) | **51 KB** | **20 KB** | **17 KB** |
| ↳ JS script data (24 scripts + 7 shared typing maps) | 16 KB | 6 KB | 5 KB |
| N-API `.node` (linux-x64, stripped) | **857 KB** | **347 KB** | 287 KB |
| npm package (with one native binary) | **1.5 MB** unpacked | **577 KB** tarball | |
| Python extension `.so` (linux-x64, stripped, without PGO) | 733 KB | | |
| Native Rust binary (stripped, minimal program) | 554 KB | | |
| Native Go binary (stripped, minimal program) | **1.81 MB** | | |

- **The WASM is a third of its size before (`192 → 67 KB`, `76 → 31 KB` gzipped) and 1.6× faster.** The compact script data replaced `lipi_data.bin` (−77 KB), the crate is `no_std` with a 1 KB allocator and a panic handler that traps (no `std`, no formatting), its only entry takes numbers (the texts go through two buffers), and it is compiled with `opt-level = "z"` + `wasm-opt -O3`, about 5% slower and 10 KB smaller than `"s"`.
- **Prefer the `.wasm` file to the base64 copy where you can.** It is 31 KB gzipped instead of 41 KB, cached on its own and compiled while it downloads. `lipilekhika/wasm` picks it automatically in browsers, Workers and Edge (see the WASM docs).

---

## 5. How the Engine Works Under the Hood

Shared algorithmic & data-layout techniques power the three engines (the first one in Rust and JS only; the share of the gain each of the others gave when it was added in brackets):

0. **Action table of the usual characters** *(Rust and JS: transliteration in about half the time)*  
   Most of a text is characters that are read on their own and written as one krama. Whether that is so for a character depends on its lookup, the map entry it starts, the kind of its krama and the character after it. All of it is one `u32` per character of the script (`usual_chars.rs`, `usual_chars.ts`): the krama to write, the two characters that could continue it to a longer text, and flags (ends the syllable, is a vyanjana, is copied, needs the general step). The loop loads that number, checks the next character against it and writes the krama. Everything the table can not say goes to the general step, which is always right.
1. **Zero-cursor streaming fast paths** *(~55–65%)*  
   Over 95% of calls have no custom rules, aren't from Tamil-Extended, and don't use Sinhala conjunct-enabling ZWJ. Mode-specialized streaming loops (`Brahmic → Brahmic`, `Other → Brahmic` [one-shot & typing], `Brahmic → Other`, and in Rust and JS also `Other → Other` and Tamil-Extended as the target) scan input directly without pre-building a cursor table, piece-offset array, or per-call context object. Differential parity tests in all three languages verify they match the generic path identically.
2. **Combined single-lookup `CharIndexTable` + inline primary Unicode block** *(~15–20%)*  
   80–97% of Brahmic characters are not keys of Step 1 (`text_to_krama_map`) and are read in Step 2 (`krama_text_arr`). One `u16` lookup table encodes skip chars, Step 1 map starts and Step 2 direct krama indices together, so a character takes one lookup instead of three. The script's most-populated 128-codepoint block is looked at first (no block-search loop on the hot path).
3. **Inline 2-slot `CompactTrie`** *(~15–20%)*  
   Across all 24 scripts, **99.93%** of multi-character transition checks have only 1 or 2 possible next characters. Storing two inline `(char, target_index)` pairs plus an overflow table eliminates substring slicing and hash-map lookups on every step of multi-char tokens (`kh`, `Sh`, `kSha`, `RRi`, …).
4. **Flat `KramaMeta`** *(~5–10%)*  
   Flattens `krama_text_arr → list_ref → list → type / mAtrA_krama_ref` plus halant/nuqta checks into dense per-krama integer arrays and bitflags — no pointer chasing or string comparisons on the hot path.
5. **Packed 3-byte shift-register `PrevContext`**  
   Context tracking only ever inspects the last 3 items' `ListKind` (3 bits) and whether an item was a nuqta (1 bit). Packing the entire 3-slot window into a single 32-bit integer (`(state << 8) & 0x00FFFFFF | tag`) keeps it in one CPU register.

### Output Without Branches (Rust) and Without Ropes (JS)

- **Rust:** the output is a pointer, a length and an end in registers (a `&mut String` that is passed to a call has to live in memory). Room for the texts of a step is made once at its start, each text is then one unaligned 8-byte store. A halant or inherent vowel that depends on the item before is always stored, only the length added for it depends on the condition: branch misses went down to 40% of what they were.
- **JS:** the units are written to one `Uint16Array` that every call reuses, made into a string once at the end (`Buffer.toString('utf16le')` in Node.js / Bun / Deno, `TextDecoder`, or `String.fromCharCode` for short texts). `out += piece` makes a rope node per piece, and the engine walks all of them when the string is first read.
- **JS, what V8 needs to keep the loop in registers:** the constants of the loop are literals or locals (a module variable that the bundler did not inline is a memory load, and makes the values computed with it tagged), and the array is a `const` of the loop, which grows outside of it.

### Incremental Typing (Rust and JS)

Typing used to transliterate the whole pending word again on every key, so a word of `n` keys cost `O(n²)`. The typing context now saves a checkpoint `(input position, output length, PrevContext)` just before the last token that a later key can still change, and resumes from it, so each key costs about the same whatever the word length. The diff against the previous output compares 8 bytes at a time (`u64` XOR + `trailing_zeros`), and `emulate_typing` borrows the added text instead of allocating a `String` per key. This took Rust typing from `57.3 ms` to `25.6 ms` (**−55%**), and every binding with it (Kotlin `154 → 119 ms`, Python `168 → 136 ms`, N-API Node `166 → 143 ms`). In JS it was a large part of `344 → 148 ms`. A test checks every key of the corpus against a full re-transliteration, including option changes mid-word.

### Language-Specific Wins (and What Didn't Port)

| Technique | Rust | Go | JS / TS | Why |
|---|:---:|:---:|:---:|---|
| Action table of the usual characters | ✅ | ❌ | ✅ | Not ported to Go yet |
| Combined `CharIndexTable` + inline primary block | ✅ | ✅ | ✅ | Portable (`[u16; 128]` / `[128]uint16` / `Uint16Array`) |
| Brahmic-first char lookup + `0xE0` 3-byte UTF-8 decode | ✅ | ❌ | ❌ | Rust looks in the script's primary block before the ASCII table, and decodes the 3-byte Indic range (all `0xE0 …`) in one branch |
| `Other → Other` and Tamil-Extended target streaming fast paths | ✅ | ❌ | ✅ | Not ported to Go yet (IAST/ITRANS/HK/SLP1/Normal pairs, `TypingToOther`) |
| Checkpointed incremental typing | ✅ | ❌ | ✅ | Not ported to Go yet; see [Incremental Typing](#incremental-typing-rust-and-js) (the diff compares 8 bytes at a time in Rust) |
| Inline 2-slot `CompactTrie` | ✅ (12 B AoS) | ✅ (16 B AoS) | (in the action table) | The usual loop of JS has the two characters and their targets in its table, the general step searches short arrays |
| Flat `KramaMeta` + 3-byte shift-register context | ✅ | ✅ | ✅ | Portable across all 3 |
| Zero-cursor streaming fast paths + direct typing path | ✅ | ✅ | ✅ | Portable (UTF-8 in Rust/Go, UTF-16 `charCodeAt` + surrogate check in JS) |
| Prebuilt tables in `lipi_data.bin` (no JSON/gob decoding) | ✅ | ✅ | ❌ | Rust casts the file's sections in place after validating them once; Go decodes the same embedded `lipi_data.bin` directly with zero-copy strings; JS embeds compact encoded data for all scripts (Brahmic block-offset strings + delta-encoded shared typing maps, decoded lazily on first use with no fetch or dynamic import) and builds its tables per script |
| Padded `krama_text_blob` + 8-byte unaligned `u64` copy | ✅ | ❌ | ❌ | Rust-only (`unsafe` raw pointer write); Go/JS append slices/strings safely |
| `decode_utf8_unchecked` | ✅ | ❌ | ❌ | Rust `&str` guarantees valid UTF-8; Go uses inline ASCII check + `utf8.DecodeRuneInString` |
| `Cow::Borrowed` skip-copy on output replace rules | ✅ | N/A | N/A | Go and JS strings are already immutable references |
| Zero-copy `unsafe.String` on unshared output buffer | N/A | ✅ | N/A | Matches Go stdlib `strings.Builder.String()`, halving one-shot allocations (-84% bytes) |
| Synchronous cached-script lookup (skip `Promise.all`) | N/A | N/A | ✅ | Eliminates per-call `Promise.all` array + microtask hops on cached scripts |

### FFI & Binding Layer

Because the Rust core takes only ~6 ms on the whole corpus, binding overhead accounts for about half of the runtime in N-API, WASM, Kotlin, and Python. Each binding eliminates per-call string marshalling and allocations in its own way:

- **N-API (`lipilekhika/node`):** Passes integer script IDs instead of script strings, decodes JS strings via stack-buffered `napi_get_value_string_utf16` + Rust UTF-16→UTF-8 (bypassing V8's slower scalar `napi_get_value_string_utf8`), returns outputs via `napi_create_string_latin1` (ASCII) / stack-buffered `napi_create_string_utf16` (non-ASCII), batches array inputs in one native call (`transliterateManyById`), and sends typing keystrokes as a single `u32` code point writing counts into a reused `Uint32Array(2)`.
- **WASM (`lipilekhika/wasm`):** One entry point that takes four numbers (length, script IDs, options). The input is encoded into a buffer that is kept in the linear memory (`TextEncoder.encodeInto`), the output is decoded from where the module left it (`TextDecoder.decode`). No string conversion of `wasm-bindgen` is used, an array is a call per item.
- **Python (PyO3):** Fast-paths `None`/empty options without constructing a `HashMap`, skips `allow_threads` GIL detach/reattach below 2,048 bytes, returns a frozen `TypingDiff` reusing an interned empty string, and passes single-char typing keys directly to `take_key_input_char`.
- **Kotlin (JVM/JNI):** Resolves script names to integer IDs in a cached ASCII-lowercase map on the JVM side, reads/writes Java UTF-16 strings through stack-buffered `GetStringRegion` + Rust UTF-16 transcoding (handling lone surrogates natively), and packs typing counts into a single `jlong` return.

---

## 6. LLVM PGO & What We Tested and Skipped

### LLVM Profile-Guided Optimization (PGO)

Shipped native **N-API** (`release_js.yml`, all 9 targets) and **Python** (`release_python.yml`, all wheel targets) release binaries are compiled with IR-level LLVM PGO (`-Cprofile-generate` → `llvm-profdata merge` → `-Cprofile-use`), trained on the shared corpus. Measured back-to-back on P-core 0 (`taskset -c 0`, `./scripts/bench-pgo.sh`):

| Target | Workload | Standard release (`lto`, `cgu=1`) | LLVM PGO | Gain | Shipped in release? |
|---|---|---:|---:|---:|---|
| **Rust core** *(Criterion)* | Transliteration | 5.60 ms | **5.49 ms** | **−2%** | No *(user's `cargo build`)* |
| **Rust core** *(Criterion)* | Typing (`Normal`) | 20.77 ms | **18.24 ms** | **−12%** | No *(user's `cargo build`)* |
| **N-API, Node.js** *(mitata)* | Transliteration | 12.32 ms | **12.00 ms** | **−2.6%** | **Yes** (`release_js.yml`) |
| **N-API, Node.js** *(mitata)* | Typing (`Normal`) | 146.53 ms | **136.80 ms** | **−6.6%** | **Yes** (`release_js.yml`) |
| **Python (PyO3)** *(pytest-bench, measured at #252)* | Transliteration | 19.30 ms | **18.40 ms** | **−4.7%** | **Yes** (`release_python.yml`) |
| **Python (PyO3)** *(pytest-bench, measured at #252)* | Typing (`Normal`) | 149.68 ms | **136.32 ms** | **−8.9%** | **Yes** (`release_python.yml`) |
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
| Action tables, smaller WASM and JS bundle | **5.6 ms** *(5.5 PGO)* | **18.1 ms** | **12.0 ms** | One number per character for the usual loops, output in registers (Rust) / one reused UTF-16 array (JS), checkpointed typing in JS (`344 → 148 ms`), Tamil-Extended as a fast path target, WASM `192 → 67 KB` raw / `76 → 31 KB` gz and `26 → 16 ms`, UMD bundle `23.0 → 19.5 KB` gz |

*(Earlier corpus had 8,879 cases vs 9,778 today after adding IAST/ITRANS/HK/SLP1.)*
