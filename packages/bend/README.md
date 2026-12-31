# Lipi Lekhika in Bend (experiment)

A port of the transliteration engine of the [Rust core](../rust) to [Bend](https://github.com/bendlang/bend) 2.0.41, to see how its speed compares. It is not published and nothing depends on it. Bend is a pure language whose compiler is also a proof checker: no mutation, no loops, no `if`, every recursion has to be shown to end.

**In it:** transliteration between all 24 scripts, with Tamil-Extended. **Not in it:** typing, custom options, and decoding the script data, which [`scripts/tables.ts`](scripts/tables.ts) does before. The baseline is the Rust core of `feat/js-v2-sync-embedded-data` (`d48e42b`), like for [`packages/blood`](../blood).

**The outputs are the same as Rust's:** 9,747 cases of the test data and 215,706 random ones (all script pairs, 13 seeds). That is tested, not proved.

## Results

Intel Core i5-12450H (one P-core, one thread), Linux, Rust 1.100, Bend 2.0.41 with Clang 23, Node.js 26, Bun 1.5. One pass over 9,747 texts, 1.16M characters of output. Both programs get exactly the same texts.

| Native | Time | CPU cycles | |
|---|---:|---:|---:|
| **Rust, UTF-16** | **5.0–5.2 ms** | **22M** | 1× |
| Rust, UTF-8 | 5.6–5.7 ms | 25M | 1.1× |
| **Bend, arrays** of code points | **6.7 ms** | **29M** | **1.3×** |
| Bend, `String` in and out | about 10 ms | 41M | 1.8× |

- The arrays are a kinder test for Bend than for Rust: they are one word per character, so nothing is encoded or decoded, and the output goes to the same array each time. Rust makes a new string for each text.
- `String` is what a program in Bend would normally have: a linked list with a cell per character. The row is the time with strings (14 ms, 60M cycles) without the time to make the inputs (4 ms, 19M).

| In JavaScript | Rust (WASM) | Bend (JavaScript) | |
|---|---:|---:|---:|
| Node.js | **8.7–9.8 ms** | 47–77 ms | 5–7× |
| Bun | **7.8–9.1 ms** | 91–131 ms | about 12× |

Bend has no WASM target, only JavaScript. These were measured on a busy machine, so take them as rough. A read of an array makes a pair, and a function that returns several values makes an object: in C both disappear, in JavaScript they are allocated for each character.

| Compile times | Bend | Rust (from `packages/blood`) |
|---|---:|---:|
| Check | 0.21 s | 0.28 s, after an edit 0.14 s |
| Release build | 1.8 s (0.6 s of it to C) | 4.8 s, after an edit 4.7 s |

(The Rust crate also has typing, custom options and the decoder, and is built with LTO.)

The engine is 1,130 lines of code, in Rust the same files are 784, with the calls for custom options.

## Why it is this fast

- `Array<U32>` is the one mutable thing: it has a single owner, so a write can be done in place. Everything that is looked up is in one such array, with the same action table as in Rust: one `u32` per character.
- Bend compiles a function that only calls itself at the end to a C loop, and a record like `Loop{m, o, pos, at, idx, av, go}` to local variables. The hot loop is one loop of machine code, much like the one of Rust.
- What is left: 49% more instructions than Rust. Every index is masked with the length of its array, there is a test of the counter that proves the loop to end, and more values are spilled to the stack.

One thing to know: Bend cannot ask for a function to be inlined. When `loop.act` was called in two places, Clang stopped inlining it as soon as the engine was used more than once, and everything took 1.7 times as long. Now it has one call.

## What is proved, and what is not

`bend engine.bend --check-only` says `ALL PROOFS CHECK`. For this program that means: the types are right, no array is used by two owners, and every function ends. There is no `@unsafe`.

It does not mean that the transliteration is right:

- The loops count down from the length of the text. That this is enough steps is only tested.
- An index past the end of an array is not an error, it wraps around. A wrong one gives a wrong character, not a crash.
- Bend can prove laws about a program (`LAWS.bend`, `PROOF.bend`). There are none here.
- `--verdict`, the strict check with a separate kernel written in Lean, was not run: it needs Lean 4.34.

## Notes on the language

- An array read gives the array back beside the value, and only a function parameter can be taken apart. So a function ends at each read that the next step depends on: that is why there are 250 of them (`step.a`, `step.b`, ...).
- Two functions cannot call each other, only themselves.
- Numbers are `U32`, `F32` and `Nat`. There are no bytes, so text in UTF-8 would have to be read out of words.
- The clock counts milliseconds, so the benchmark times 20 passes at once.

## Running it

Needs Bend 2.0.41, Clang, Node.js and Bun. The cases and the Rust programs are the ones of `packages/blood`.

```sh
(cd ../blood && bun scripts/bench.ts build)   # once

bun scripts/bench.ts build      # case files and programs, to out/
bun scripts/bench.ts check      # compares every output with the one of Rust
bun scripts/bench.ts native     # speed
bun scripts/bench.ts js         # speed of the JavaScript build
bun scripts/bench.ts compile    # check and build times
```

| | |
|---|---|
| [`engine.bend`](engine.bend) | The engine: `engine.rs`, `matcher.rs` and `tamil_ext.rs` of `packages/rust/src/transliterate` |
| [`main.bend`](main.bend) | The benchmark program |
| [`scripts/tables.ts`](scripts/tables.ts) | Decodes the script data and the cases to one file of words |
| [`scripts/bench.ts`](scripts/bench.ts) | Builds, checks and times everything |
