# Lipi Lekhika in Blood (experiment)

A port of the [Rust core](../rust) to [Blood](https://github.com/anomalyco/blood) 0.0.28, to see how its speed, compile times and WASM compare. It is not published and nothing depends on it.

It is the same design, file by file: the engine for UTF-8 and UTF-16, all custom options, Tamil-Extended, typing with checkpoints, and the same embedded script data. Left out are the lists of scripts, languages and typing keys, the script aliases and the idle timer of typing. The baseline is the Rust core of `feat/js-v2-sync-embedded-data` (`d48e42b`), which is about twice as fast as the one on `main` (#264).

**The outputs are the same:** 13,871 cases of the test data and 69,120 random ones (all script pairs, random options, typing), in both encodings and in the WASM modules, with lone surrogates too.

## Results

Intel Core i5-12450H (one P-core), Linux, Rust 1.100, Blood 0.0.28, Node.js 26, Bun 1.5. Pre-alpha compiler: expect these to change.

### Speed

ms for one pass over the corpus (9,778 texts, 2.41 MB; typing: 4,010 texts, 539k keys), the lower the better.

| | Transliteration, UTF-8 | UTF-16 | Typing |
|---|---:|---:|---:|
| **Rust** (as shipped) | **5.38** | **4.78** | **21.8** |
| Rust, `x86-64-v3` + overflow checks (what Blood does) | 5.44 | 4.91 | 22.7 |
| **Blood** | **6.30** (1.17×) | **5.82** (1.22×) | **25.3** (1.16×) |
| Blood, into a reused buffer of bytes (no UTF-8 check) | 5.78 | | |
| Blood, `BLOOD_CPU=generic` | 7.72 | 5.84 | 25.3 |

Blood builds for CPUs with AVX2 by default, Rust for any x86-64. To run on any x86-64 too, Blood has to be built like in the last row.

### WASM

Both are called with the strings of JS, copied through a `Buffer`.

| | Rust | Blood | |
|---|---:|---:|---:|
| Corpus, Node.js | **8.42 ms** | 10.42 ms | 1.24× |
| Corpus, Bun | **7.76 ms** | 9.52 ms | 1.23× |
| Size | **60.1 KB** | 81.3 KB | 1.35× |
| Size, gzip / brotli | **27.2 / 22.9 KB** | 36.6 / 31.3 KB | 1.35× |
| Compile + instantiate, Node.js | **0.49 ms** | 1.00 ms | |
| First call / the first one with another script | 1.34 / 0.05 ms | 1.37 / 0.08 ms | |

Other runs gave 1.23–1.24× in Node.js and 1.15–1.24× in Bun.

### Compile times

Seconds, the median, 12 threads. "One crate" is Rust with its dependencies (serde, strum, derive_builder, ...) already compiled, Blood has none. An edit is a changed constant of the engine.

| | Rust, all | Rust, one crate | Blood |
|---|---:|---:|---:|
| Check, cold | 3.69 | 0.28 | **0.18** |
| Check after an edit | | 0.14 | **0.05** |
| Dev build, cold | 4.00 | **0.68** | 1.10 |
| Dev build after an edit | | 0.27 | 0.29 |
| Release build with LTO, cold | 8.79 | 4.76 | **3.72** |
| Release build after an edit | | 4.67 | **2.53** |
| WASM, cold | 5.92 | **1.67** | 7.19 |
| WASM after an edit | | 1.63 (+ 0.30 `wasm-bindgen`, `wasm-opt`) | **0.61** |

- `blood check` is not all of the checks: a stricter ownership pass sees generic functions only when `blood build` makes an instance of them. Twice it refused code that `check` had accepted.
- The first WASM build also compiles the parts of Blood's `std` that are used. Rust has them compiled for every target.

### Unsafe code

| | Rust | Blood |
|---|---|---|
| Core | 7 `unsafe` blocks and an `unsafe fn` | **none** |
| WASM binding | 5 blocks, 2 `unsafe impl Sync`, an unsafe `GlobalAlloc` | **none** (the allocator is of Blood's runtime) |
| Bounds checks in the hot loop | only for reading the text (else `get_unchecked`, raw pointers) | everywhere in the source. The compiler removes the ones of the tables, and of the output in UTF-8. In UTF-16 one is left per store |
| Integer overflow | wraps in release builds | traps, but wraps in the hot loop (`@overflow(wrap)`). An index that wrapped would still be caught by a bounds check |
| Code lines, same scope | 2,236 | 2,075 |

Blood has no `unsafe` blocks: raw pointers need the service `std.Unsafe`, which a function has to declare in its signature up to `main`. [`core/package.blood`](core/package.blood) has `caps: []` and no `ffi`, so the compiler refuses them in the core.

## What makes it fast

| Technique | Rust | Blood |
|---|---|---|
| Action table: one `u32` per character | same | same |
| One 8 byte store per text (16 in UTF-16) | `write_unaligned` through a raw pointer | `store_u64_le_slice`, bounds check removed. UTF-16: a loop over the 8 units after one `assert` that they fit, which becomes one store |
| One check of the room in the output per step | `at > limit`, pointers | `len > limit`, then the compiler knows that 32 more units fit (it uses that in UTF-8) |
| Table lookups without a bounds check | `get_unchecked` | tables of 128 and 512 with an index of 7 and 9 bits |
| Halant / inherent vowel always stored, only its length depends | same | same |
| State of the loop in registers | output moved to local pointers | loop in its own `@inline(always)` function: the output is a slice parameter, the state is returned |
| Output buffer | uninitialized, new for each call | memory has to have a value, so a scratch buffer is kept in the `Engine` and the result is copied out of it (2% faster than a new zeroed one) |
| Result as text | `from_utf8_unchecked` | is validated again (4% of the time) |

What the experiments gave:

- **Overflow checks** (in CPU cycles): outside of the hot loop less than 0.5%, so they stay on there. In the hot loop another 1% in UTF-8 and 4% in UTF-16, so it wraps. Rust with `-C overflow-checks=on` takes 2% and 4% more.
- **One check for the 8 units of a UTF-16 store:** WASM 7% faster in Node.js, the same in Bun, 1% smaller. With a check per unit the compiler also made one store, but added a second copy of the loop for when one fails.
- **Reading a character without any branch:** 6% *slower*. Whether a character is of the script's block is predicted well. With a conditional move the next load has to wait for the length of this character.
- **`--lto full`:** typing 12% faster, transliteration 3%, and the binary 19% smaller.
- **WASM `--opt s`:** 24% smaller than `2`, at the same speed in Node.js and 4% slower in Bun. (`z`: 5% smaller again, but 35–40% slower.) `wasm-opt` after it is 4% faster in Bun and 5% slower in Node.js, so it is not used.
- **`@cold` on the decoder, and small helpers for `from_utf8_lossy` and `std.bytes.cmp`:** 11 KB less WASM.

## Where the rest of the time goes

The hot loops of both are nearly the same machine code (both compilers use LLVM). The differences:

- **Native:** a few more spilled registers in the loop, the UTF-8 check of the result, and typing is slower in many small places without one that stands out.
- **WASM:** indexes are `u64` in Blood, on wasm32 each address is a conversion more. There are no mutable globals, so the script data is in a `std.hot` box whose handle JS passes to every call, and code of a package cannot get the address of a slice, so the output is copied to a buffer of the caller. The box and the copy are about 1 ms of the 10.
- **WASM size:** checks and their traps, and more code of the runtime (allocator, `str`, boxes).

## Notes on the language

- No associated types, supertraits or generic type aliases: `Encoding` is a trait of the unit (`u8`, `u16`), and every generic function repeats its bounds.
- In generic code a value of a type parameter counts as a possible borrow, even when it is `Copy`. Where that was refused a trait function that returns `Self from {}` helped.
- A `struct` cannot own buffers and take over a borrow that is moved into it. `Run` and `TypingContext` are plain state, and the borrowed `Config` is an argument.
- The error messages are very good: position, reason and mostly the fix.

## Running it

Needs [Blood](https://blood-lang.org) 0.0.28, Clang 16+, Cargo, `wasm-pack`, `wasm-opt`, Node.js and Bun. The linker is the LLD that comes with Rust.

```sh
bun run gen:test-data                  # once, in the repo root

cd packages/blood
blood check && blood test && blood lint
bun scripts/bench.ts build             # all programs and modules, to out/
bun scripts/bench.ts check             # compares all outputs
bun scripts/bench.ts native            # speed
bun scripts/bench.ts wasm              # speed and size
bun scripts/bench.ts compile check     # compile times, also: compile release, compile wasm
```

Blood has no `include_str!`: after a change of the script data run `bun scripts/embed_script_data.ts` (`build` does it too).

| | |
|---|---|
| [`core`](core/src) | The engine: `engine.blood`, `matcher.blood`, `typing.blood`, ... like the files in `packages/rust/src` |
| [`wasm`](wasm/wasm.blood) | The WASM module |
| [`bench`](bench) | The same benchmark program in both languages, and the harness for the WASM modules |
