# lipilekhika in Rattle (experiment)

A port of `packages/rust` (at `a476773`, the v2 branch before #268) to [Rattle](https://github.com/anthropics/rattle), to see how it performs and what can be proved about it. Kept for reference only, it is not a package.

- `src/`: the engine, the same modules as the Rust package
- `kernel/`: the low-level text and buffer code, written in Rattle with specs (`kernel/specs`) and proofs (`kernel/proofs`)
- `test_data/`, `harness/`: the reader of the repo's `test_data` YAML and the test runner
- `programs/lipi`, `programs/bench`: a small CLI and the benchmark, `bench/compare.py` compares runs with the Rust package

## Running

Needs the `rattle` compiler on `PATH` and the repo's test data (`bun run gen:test-data`).

```sh
./test.sh            # the tests, also with -O3
./build.sh bench -O3 # build/bench
./prove.sh build //kernel //:lipilekhika   # the proofs (needs Rattle's source and Bazelisk)
```

## Results (December 2026)

- All 40 tests pass, in a dev build and with `-O3`
- Speed compared with `rustc`: transliteration about 1.17× the time, typing about 1.06×
- The safety check of the whole crate passes. The kernel is proved to do what its specs say
- Not ported: the typing fix of #268 (`lAUM` typed as `lOM`) and its 6 new typing cases
