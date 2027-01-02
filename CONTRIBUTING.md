# Contributing

## Prerequisites

- [**Node.js**](https://nodejs.org) >= 20
- [**Bun**](https://bun.sh)

The repo root is a [Bun workspace](https://bun.sh/docs/install/workspaces) of the root (test data generation), [`lipi_script_data`](lipi_script_data) (the script data) and [`packages/js`](packages/js), with one `bun.lock`. Install them all from the repo root:

```sh
bun install
```

The docs & web client ([`docs/docs-and-web-client`](docs/docs-and-web-client)) is not part of the workspace (it has its own `bun.lock`), install it there when you work on it: `cd docs/docs-and-web-client && bun install`.

CI installs only what a job needs: `bun install --frozen-lockfile --filter './' --filter '@lipilekhika/script-data'` installs the root and the script data package without the JS package's build and test tools.

## Generate test data

From the repo root, generate transliteration test fixtures:

```sh
bun run gen:test-data
```

Output is written to `test_data/transliteration/`, alongside manual cases under [`test_data/`](test_data/) (e.g. `test_data/typing/`).

These are test cases generated from text data and older version of lipi lekhika, manual test cases are also there alongside it.

### Standard scheme test data (vidyut-lipi)

The test data of the standard romanization schemes (`test_data/transliteration/std-*/`) is generated from the output of [`vidyut-lipi`](https://github.com/ambuda-org/vidyut) (MIT) for the same inputs. Unlike the `auto-*` data it is **committed** and not regenerated in CI: rerun it by hand after changing the inputs or adding a scheme, and review the diff. From [`scripts/tools/vidyut-test-data`](scripts/tools/vidyut-test-data) (needs only Cargo, it is not part of the workspace):

```sh
cargo run --release              # all the schemes
cargo run --release -- SLP1      # only some of them
```

Where lipilekhika writes differently from vidyut on purpose (eg. SLP1 `|` is written `Lh`), the generator changes the vidyut output, see `normalize_output` in [`src/main.rs`](scripts/tools/vidyut-test-data/src/main.rs).

## Script data (`lipi_script_data`)

The script data that every package uses is defined in [`lipi_script_data`](lipi_script_data), a private workspace package (`@lipilekhika/script-data`):

- `src/input_data/` — the data of each script, `src/lang_list/` — the script and language list (`langs.json`, script IDs) and the aliases
- `src/*_schema.ts`, `src/krama_array_keys.ts`, `src/custom_options_input.ts` — the types of the input and generated data, and the custom options
- `src/make_output_script_data.ts` — the generator

`bun run make-script-data` (from the repo root, or in `lipi_script_data`) writes the data to `lipi_script_data/output/` (gitignored) and copies it into each package:

| Package | Gets | Committed |
| --- | --- | --- |
| JS | `packages/js/src/script_data/index.ts` (the compact encoded data of all scripts and delta-encoded shared typing maps, embedded in every build and decoded per script on first use), `src/custom_options.json` | no |
| Rust | `src/generated/script_data.txt` (the same encoded data, written by `make-script-data` itself), and the JSON in `packages/rust/data/`, from which `lipilekhika-datagen` writes `src/scripts.rs`, `src/custom_options.rs` | the generated files |
| Go | `packages/go/lipilekhika/data/script_data.txt` (the same file as for Rust) and `internal/scriptdata/script_list_gen.go` (written by `make-script-data` itself) | yes |
| Python | `packages/python/lipilekhika/types.py` | yes |
| Zig | `src/generated/script_data.txt` (the same file as for Rust), and the JSON in `packages/zig/data/`, from which `zig build gen-data` writes `src/generated/scripts.zig`, `src/generated/custom_options.zig` | the generated files |

So it also needs [**Rust**](https://www.rust-lang.org) / [**Cargo**](https://doc.rust-lang.org/cargo/) with the `rustfmt` component (included by default with rustup), [**Go**](https://go.dev) and [**Zig**](https://ziglang.org). Without them the rest of the data is still generated, but it warns that the committed Rust (or Go, Zig) data was not updated. Run it after changing the script data, and commit the updated files.

The JS package imports the types and the script list from it (`@lipilekhika/script-data/...`), bundled into its build and its `.d.ts` files.

From `lipi_script_data`:

```sh
bun run make-script-data   # generate the script data of all packages
bun run check              # typecheck
bun run lint               # oxlint
bun run test               # checks of the generated data (bun test, run make-script-data first)
```

## JS package (`packages/js`)

Run `bun run make-script-data` from the repo root first (`bun run build` also runs it).

From `packages/js`:

```sh
bun run check              # typecheck
bun run build:lib          # only the ESM / CJS build of the package (`dist/esm`, `dist/cjs`), 2 s
bun run bench              # cold single-pass benchmark (see Benchmarks below), bench:bun for Bun
bun run bench:suite        # statistical benchmark suite (mitata), bench:suite:bun for Bun
bun run test:run           # run tests once
bun run test:runtime       # JS, WASM and N-API under vite-node and bun (needs bindings)
bun run test:runtime:dist  # same against the built package, under node and bun (after `bun run build`)
bun run test:workerd       # `lipilekhika/wasm` in the Cloudflare Workers runtime (workerd, after `bun run build`)
bun run test:package       # the packed tarball: every entry (JS, WASM, N-API) with import / require under node, bun and deno (`--runtimes`), types, @vercel/nft tracing
bun run test:bundlers      # `lipilekhika/node` and `lipilekhika/wasm` through bundlers and Next.js / SvelteKit / Nitro / Netlify deployments (after `bun run build`; `--pm npm|pnpm`, `--only <names>`)
bun run test:browser       # `lipilekhika/wasm` bundled for the browser, the UMD build and `dist/esm` imported with no bundler (CDN), run in headless Chrome / Chromium (after `bun run build`; `--only <names>`)
```

The `test:package`, `test:bundlers`, `test:browser` and `test:workerd` checks pack the package themselves, or take a packed one with `--tarball <file>`. In CI ([`js_ci.yml`](.github/workflows/js_ci.yml)) one job builds and packs the package, and the checks of the tarball run in parallel jobs: the package check on Node 22, 24 and 26 (with Bun and Deno on 24), the bundlers (Bun plus pnpm's isolated layout via `--pnpm-strict`), the browser (Chrome of the runner, `--require-browser`) and workerd. Only the Linux x64 native binary is built there; the release ([`release_js.yml`](.github/workflows/release_js.yml)) checks the tarball with every native binary on each platform, the musl ones in an Alpine container, and the bundlers on Windows too, in parallel with the browser and workerd checks.

Tests need native bindings — run once (or after binding changes in rust package):

```sh
./get_bindings.sh
```

### Type declarations

The workspace uses TypeScript 7 (the native `tsc`; the docs & web client, outside the workspace, still uses TypeScript 5). It has no JS compiler API, so `bun run build` emits the declarations with `tsc` (`--emitDeclarationOnly` into `dist/types`, and those of `lipi_script_data` into `dist/types/script-data`), then [API Extractor](https://api-extractor.com) (which runs its own TypeScript) bundles them into one self-contained `.d.ts` per entry. [`scripts/tsconfig.api-extractor.json`](packages/js/scripts/tsconfig.api-extractor.json) maps the `@lipilekhika/script-data/...` imports to the emitted declarations, so they are inlined: the published `.d.ts` files import nothing. `bun run test:package` typechecks them from the packed tarball.

### WASM & N-API bindings

`get_bindings.sh` builds both:

- **WASM** — `wasm/gen_wasm.sh` → `wasm/pkg/`. The crate is made to be small: `no_std` with its own allocator, and one entry point that takes numbers (`wasm/core.ts` reads and writes the texts in the linear memory)
- **N-API** — `binding/gen_node_bind.sh` → `binding/pkg/`

## Rust package (`packages/rust`)

Requires [**Rust**](https://www.rust-lang.org) / [**Cargo**](https://doc.rust-lang.org/cargo/) >= 1.88. The script data is committed, so building needs only Cargo. Run `bun run gen:test-data` from the repo root before running the tests.

From `packages/rust`:

```sh
cargo check
cargo test              # or cargo test --release
cargo bench             # statistical benchmark suite (criterion), see Benchmarks below
```

#### Script data

The crate embeds generated files that are **committed to git**:

- `src/generated/script_data.txt` — the data of all scripts, the typing maps and the rules of the custom options as compact text: the encoding of the JS package, one script per line (described at `write_js_script_data` of [`make_output_script_data.ts`](lipi_script_data/src/make_output_script_data.ts)). A script is decoded on its first use (`src/script_data/decode.rs`). The Go package embeds the same file
- `src/scripts.rs` — the `Script` / `ScriptListEnum` enums and the script/language/alias lists
- `src/custom_options.rs` — the `CustomOptions` struct and its builder

`script_data.txt` is written by `bun run make-script-data` ([script data](#script-data-lipi_script_data)). The Rust files are written by [`datagen/`](packages/rust/datagen) (`lipilekhika-datagen`, not published), which reads the JSON that `make-script-data` copies into `packages/rust/data/` (gitignored); they are generated with `quote!` and formatted with `rustfmt` (needs the `rustfmt` component).

After changing script data, run `bun run make-script-data` from the repo root (it also runs `cargo run -p lipilekhika-datagen`) and commit the updated files. Encoding is deterministic and a file is only rewritten when its content changes, so unchanged data never shows up in `git status`. CI fails if the committed files are out of date (`cargo run -p lipilekhika-datagen -- --check`, then `git diff` of the generated files).

## Python package (`packages/python`)

Requires [**uv**](https://docs.astral.sh/uv/) (manages Python >= 3.10 via [`.python-version`](packages/python/.python-version)).

From `packages/python`:

```sh
uv sync                                    # create .venv and install deps
uvx maturin develop --release              # build Rust Python bindings
uv run pytest                              # tests
uvx ty check                               # typecheck (CI runs it)
uvx ruff check .                           # lint (`--fix` applies the safe fixes)
uvx ruff format .                          # format
uv run pytest benchmarks/bench_lipilekhika.py  # statistical benchmark suite (see Benchmarks below)
```

The extension is built on the stable ABI (PyO3 features in [`binding/Cargo.toml`](packages/python/binding/Cargo.toml)): by default `abi3`, one wheel (`cp310-abi3`) for every GIL enabled CPython >= 3.10. The free-threaded Python (no GIL) needs the `abi3t` build, one wheel (`cp315-abi3.abi3t`) for CPython >= 3.15 and 3.15t: `uvx maturin build --release -i 3.15t --no-default-features --features abi3t`. The two are separate builds (with both features maturin builds `abi3t` only). The free-threaded 3.14t has no stable ABI, its wheel is version-specific: `-i 3.14t --no-default-features`. The module is declared free-threading safe (`gil_used = false`); CI runs the tests on 3.10 (`abi3`), 3.14t (`cp314t`) and 3.15t (`abi3t`), and [`tests/test_threads.py`](packages/python/tests/test_threads.py) checks that importing it keeps the GIL off. A plain `cargo build` of the binding (as in `scripts/bench-pgo.sh`) sets `PYO3_BUILD_EXTENSION_MODULE=1` the way maturin does.

Before committing Python changes run `uvx ruff format .`, `uvx ruff check .` and `uvx ty check`, all three must pass. Ruff and ty are not project dependencies and `uvx` runs their latest release, so a new release can report something new in unchanged code (ty renamed `empty-body`, which failed CI): fix it, don't silence it. The Ruff settings are in [`pyproject.toml`](packages/python/pyproject.toml) (`[tool.ruff]`).

## Go package (`packages/go/lipilekhika`)

Requires [**Go**](https://go.dev) >= 1.23. Run `bun run make-script-data` from the repo root first.

From `packages/go/lipilekhika`:

```sh
go test ./... -v                           # tests
go run ./bench/benchmark.go                # cold single-pass benchmark (see Benchmarks below)
go test -run '^$' -bench . -benchmem       # statistical benchmark suite
```

## Zig package (`packages/zig`)

Requires [**Zig**](https://ziglang.org) 0.17.1 (the `minimum_zig_version` of [`build.zig.zon`](packages/zig/build.zig.zon); Zig changes between versions, so use that one). The script data (`src/generated/script_data.txt`, `scripts.zig`, `custom_options.zig`) is committed, so building needs only Zig. Run `bun run gen:test-data` from the repo root before running the `test_data` tests.

From `packages/zig`:

```sh
zig build test                                  # unit tests, memory-safety suite, and test_data cases (Debug)
zig build test -Doptimize=ReleaseSafe           # the same, optimized with runtime safety checks on (CI runs both)
zig build test-mem -Doptimize=ReleaseSafe       # hardened DebugAllocator leak/UAF/OOM/concurrency audit only
zig build test-unit -Doptimize=ReleaseSafe --fuzz=300K   # fuzz (300K inputs; without a limit until stopped)
zig build bench                                 # statistical benchmark suite (--categories for per-category breakdown)
zig build gen-data                              # regenerate src/generated/{scripts,custom_options}.zig from data/ (make-script-data runs it)
zig build wasm                                  # WebAssembly: zig-out/wasm/lipilekhika-{small,fast}.wasm
bun wasm/smoke_test.mjs                         # verify both Zig WASM builds on all test_data + error cases
node bench/wasm_compare.mjs                     # Zig vs Rust WebAssembly: size, startup, speed, memory (or bun)
zig fmt build.zig src datagen tests bench wasm  # format
```

- Zig's std has no YAML parser: the tests and the benchmarks read the test data with their own small one, [`tests/yaml.zig`](packages/zig/tests/yaml.zig) (not part of the library). It reads the part of YAML the test data uses and fails with the file and line on anything else (flow collections, anchors, folded blocks, ...), so keep new test data to that part. The test_data tests always run (no cached result), as Zig does not see changes in those files.
- Every test uses `std.testing.allocator` (fails on any leak or double-free), and [`tests/memory_safety.zig`](packages/zig/tests/memory_safety.zig) (`zig build test-mem`, also part of `zig build test` and CI) runs a hardened `DebugAllocator` (`safety`, `never_unmap`, `retain_metadata`, `thread_safe`) across >16 KB heap spillover, exhaustive OOM injection (`checkAllAllocationFailures`), error recovery, 8-thread concurrency, and invalid UTF-8 boundary tests.
- Fuzzing needs `-Doptimize=ReleaseSafe` (or ReleaseFast): a Debug build on x86_64 is compiled by Zig's own backend, which does not add the coverage the fuzzer needs (it fails with `corrupted coverage file ... pcs_len was zero`). The fuzz test (`fuzz: any bytes ...` in `src/root.zig`) checks random bytes, script pairs and options: no crash or leak, `error.InvalidUtf8` or valid UTF-8 out. A plain `zig build test` runs it on its seed inputs only.
- The files have the same names and design as the ones of the Rust crate (`script_data/`, `transliterate/`, `typing.zig`), so a change there can be followed here. What is different is in [docs/PERFORMANCE.md](docs/PERFORMANCE.md#what-zig-does-differently).
- The script data is decoded into static storage whose size is written in `src/script_data/decode.zig` (`Pool`). When the data changes, the test `the pools have the size of the data` fails and prints the new sizes: put them there.
- Tests compare the two ways through the engine for random texts of every script pair (the loop of the usual characters and the general step, UTF-16 and UTF-8, typing with checkpoints and without).
- The WebAssembly build is [`wasm/exports.zig`](packages/zig/wasm/exports.zig), a minimal C ABI (`lipi_input`, `lipi_transliterate`, `lipi_output_address`) on the UTF-16 engine, with a 3 KB JS loader ([`wasm/lipi.mjs`](packages/zig/wasm/lipi.mjs)) instead of generated glue. `bench/wasm_compare.mjs` compares it with the Rust one (`./gen_wasm.sh` in `packages/js/wasm` first): the same output on every case, then binary/section size, startup, speed and linear memory.
- `src/generated/alphabetic.zig` (the Unicode `Alphabetic` property, which Zig's std does not have) is written by `bun scripts/gen_alphabetic.ts`.

## Kotlin package (`packages/kotlin`)

Kotlin bindings of the Rust library for the native Android app (JNI, with the [`jni`](https://crates.io/crates/jni) crate). It is internal, not published (like the Dart package). See [its README](packages/kotlin/README.md) for the API.

Requires Rust, a JDK 17 or newer, the Android SDK (`ANDROID_HOME`, or `sdk.dir` in `packages/kotlin/local.properties`), and for the Android build the NDK (installed by Gradle) and [cargo-ndk](https://github.com/bbqsrc/cargo-ndk) with the Android Rust targets (`rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android`). The Gradle wrapper downloads Gradle. Run `bun run gen:test-data` first.

From `packages/kotlin`:

```sh
./gradlew :lipilekhika:testDebugUnitTest   # tests on this machine's JVM (test_data and the API)
./gradlew :lipilekhika:assembleRelease     # the AAR, with the library for each Android ABI
./gradlew spotlessApply                    # format (check: ./gradlew spotlessCheck)
```

- Gradle builds the Rust side itself: `cargoBuildHost` (the library for this machine, for the tests) and `cargoNdk` (the Android libraries).
- The JNI glue is written by hand: a Kotlin `external fun` (in `NativeLib.kt`, or a `native...` method of `TypingContext`) and its Rust function `Java_com_shubhattin_lipilekhika_core_<Class>_<method>` in `binding/src` must change together.
- `-Plipilekhika.abis=arm64-v8a` builds for only some ABIs (the default is in `gradle.properties`).

## Android app (`mobile-app/android`)

The native app (Kotlin, Jetpack Compose), on the Kotlin package above (an included Gradle build). It needs the same tools as the Kotlin package, and a phone with USB debugging on (or over Wi-Fi with `adb pair` / `adb connect`). No Android Studio is needed: `./run.sh` builds it, installs it, starts it and shows its logs, like `flutter run` (`--watch` rebuilds on changes). See [its README](mobile-app/android/README.md).

From `mobile-app/android`:

```sh
./run.sh                                  # run on the connected phone (r rebuild, q quit)
./gradlew :app:testDebugUnitTest          # unit tests
./gradlew :app:lintDebug                  # Android lint
./gradlew spotlessApply                   # format (check: ./gradlew spotlessCheck)
```

The old Flutter app is kept in `mobile-app/flutter` (with its old release workflow), see [its README](mobile-app/flutter/README.md).

## Desktop app (`desktop-client`)

The PC app (Lipi Lekhika, with Lipi Parivartaka and the typing help as its windows) is written in Rust with [GPUI](https://www.gpui.rs) and [GPUI Kit](https://gpui-kit.com). It is a member of the Cargo workspace, so `cargo fmt --all` covers it.

From the repo root:

```sh
cargo run -p lipilekhika-ui                    # the typing tool
cargo run -p lipilekhika-ui -- --parivartaka   # only Lipi Parivartaka (its start menu entry)
cargo run -p lipilekhika-ui -- --typing-help   # only the typing help (--compare for its Compare tab)
cargo test -p lipilekhika-ui
cargo run -p lipilekhika-ui --no-default-features   # Lipi Parivartaka on its own (the Linux/macOS download)
```

- The system wide typing (the keyboard hook, Alt+X) is there on Windows and macOS. On Linux the app runs without it (that typing is the [Fcitx5 plugin](plugins/fcitx5)); everything else works.
- Linux needs the usual GPUI libraries (`libxkbcommon`, `wayland`, `vulkan` drivers, `fontconfig`, `freetype`) and GTK 3 with `libayatana-appindicator` for the tray icon.
- GPUI builds are large (a debug `target/` is several GB): `CARGO_TARGET_DIR` can put it on another disk.
- `desktop-client/vendor/gpui-pre-linux` is a patched copy of GPUI's Linux backend, see [its README](desktop-client/vendor/README.md).
- The script fonts are bundled in the binary (`desktop-client/assets/fonts`).
- Releases: Windows gets the MSI and the portable zip (`bundle.ps1`; a `portable` file next to the exe makes it portable, see `src/portable.rs`, and `desktop-client/launcher` is its `Lipi Parivartaka.exe`). Linux and macOS get Lipi Parivartaka on its own, built without the default `typing-tool` feature (no main window, tray, keyboard hook or GTK) and packed by `desktop-client/packaging/bundle-linux.sh` / `bundle-macos.sh`.

## Docs & web client (`docs/docs-and-web-client`)

The documentation site ([lipilekhika.in](https://lipilekhika.in), [Astro Starlight](https://starlight.astro.build)) and the web app are in [`docs/docs-and-web-client`](docs/docs-and-web-client). It is the full documentation of every package: the docs pages are in [`src/content/docs`](docs/docs-and-web-client/src/content/docs) (`getting-started/` per package: `javascript.mdx`, `wasm.mdx`, `python.mdx`, `rust.mdx`, `go.mdx`, ...; `reference/` for the options, scripts and typing).

- When you change a package's API or behaviour, update its page there in the same PR, not only the package's README. The READMEs stay short and link to the docs for the details (eg. the JS README links to "Bundlers and Serverless" on `getting-started/javascript`).
- The site is deployed from `main` ([`deploy_web_client.yml`](.github/workflows/deploy_web_client.yml)): a change goes live when it is merged, which can be before the package release that has it.
- It is not in the Bun workspace (own `bun.lock`, TypeScript 5). From `docs/docs-and-web-client`:

```sh
bun install
bun run dev                # local site
bun run build              # production build (needs the script data and the WASM build: `bun run make-script-data`, `packages/js/wasm/pkg`)
bun run format             # Prettier (check: bunx prettier --check .)
```

## Formatting

Format your changes before committing. Run the formatter for each package you touched; every one of them can also be run in check mode (shown in the comments) to verify without writing.

| Code | Formatter | Run from | Command |
| --- | --- | --- | --- |
| Script data (`lipi_script_data`) | [oxfmt](https://oxc.rs) | `lipi_script_data` | `bun run format` (check: `bunx oxfmt --check`) |
| JS package (`packages/js`) | [oxfmt](https://oxc.rs) | `packages/js` | `bun run format` (check: `bunx oxfmt --check`) |
| Docs & web client (`docs/docs-and-web-client`) | [Prettier](https://prettier.io) | `docs/docs-and-web-client` | `bun run format` (check: `bunx prettier --check .`) |
| All Rust crates (one Cargo workspace) | [rustfmt](https://github.com/rust-lang/rustfmt) | repo root | `cargo fmt --all` (check: `cargo fmt --all --check`) |
| Python package (`packages/python`) | [Ruff](https://docs.astral.sh/ruff/) | `packages/python` | `uvx ruff format .` (check: `uvx ruff format --check .`) |
| Go package (`packages/go/lipilekhika`) | gofmt | `packages/go/lipilekhika` | `gofmt -w .` (check: `gofmt -l .` lists unformatted files) |
| Zig package (`packages/zig`) | `zig fmt` | `packages/zig` | `zig fmt build.zig src datagen tests bench wasm` (check: `zig fmt --check build.zig src datagen tests bench wasm`) |
| Kotlin package (`packages/kotlin`) | [ktfmt](https://github.com/facebook/ktfmt) (kotlinlang style) via [Spotless](https://github.com/diffplug/spotless) | `packages/kotlin` | `./gradlew spotlessApply` (check: `./gradlew spotlessCheck`) |
| Android app (`mobile-app/android`) | [ktfmt](https://github.com/facebook/ktfmt) (kotlinlang style) via [Spotless](https://github.com/diffplug/spotless) | `mobile-app/android` | `./gradlew spotlessApply` (check: `./gradlew spotlessCheck`) |
| Dart package & old Flutter app (`packages/dart/lipilekhika`, `mobile-app/flutter`) | [dart format](https://dart.dev/tools/dart-format) (ships with the Dart/Flutter SDK) | that directory | `dart format .` (check: `dart format --output=none --set-exit-if-changed .`) |

Notes:

- `rustfmt` comes with rustup by default; the per-crate settings live in the `rustfmt.toml` files (`packages/rust`, `desktop-client`).
- Ruff isn't a project dependency, so it runs through `uvx` (like `ty`); it also formats the Python code blocks in `packages/python/README.md`. For Python, also lint and typecheck before committing (`uvx ruff check .`, `uvx ty check`), see [Python package](#python-package-packagespython).
- The committed Rust script data is formatted by its generator (`datagen`), so `cargo fmt` leaves it unchanged. The flutter_rust_bridge output (`frb_generated.rs`) is gitignored, so whatever `cargo fmt` does to it doesn't show up in a diff.

## Benchmarks

Every package has two kinds of benchmark over the same [`test_data/`](test_data/) cases (`bun run gen:test-data`), using the generated script data. **Run both**: the statistical suite to judge a change, the cold pass to see first-run latency and a quick cross-language table.

The JS script data is gitignored (Rust, Zig, and Go embed committed copies), so **after switching branches rerun `bun run make-script-data`** (from the repo root), otherwise you measure the previous branch's data.

### Statistical suites (use these to compare two versions)

Warm-up, many samples and statistics (spread / percentiles, memory or allocations). They share the workloads of the rust criterion bench: one full pass over the transliteration cases, typing emulation of the `Normal` cases, and the typing cases.

| Package | Command (from the package directory) | Tool |
| --- | --- | --- |
| Rust | `cargo bench` | [criterion](https://github.com/bheisler/criterion.rs), reports the change vs the previous run |
| JS, Node | `bun run bench:suite` | [mitata](https://github.com/evanwashere/mitata) on the built package, JS vs WASM vs N-API |
| JS, Bun | `bun run bench:suite:bun` | same suite under Bun |
| Go | `go test -run '^$' -bench . -benchmem -count 10` | `testing.B`, compare runs with [benchstat](https://pkg.go.dev/golang.org/x/perf/cmd/benchstat) |
| Python | `uv run pytest benchmarks/bench_lipilekhika.py` | [pytest-benchmark](https://pytest-benchmark.readthedocs.io) |
| Zig | `zig build bench` | [`bench/suite.zig`](packages/zig/bench/suite.zig) (own harness, ReleaseFast): median / mean / min / p75 / p99, allocations per iteration, change vs the previous run (`--categories` for per-category breakdown) |
| Kotlin | `./gradlew :lipilekhika:testDebugUnitTest --tests '*Benchmark*' -Plipilekhika.bench=true --rerun` | [`Benchmark.kt`](packages/kotlin/lipilekhika/src/test/kotlin/com/shubhattin/lipilekhika/core/Benchmark.kt) (JUnit, skipped in the normal test run), on this machine's JVM |
| Dart | `dart run scripts/benchmark.dart` | [`benchmark.dart`](packages/dart/lipilekhika/scripts/benchmark.dart), the first pass and the average of the next 20; needs the generated code and `libdart_binding.so` ([`rebuild.sh`](packages/dart/rebuild.sh)) |

Comparing two versions (eg. `main` and your branch):

- **Go**: save each run, then compare (reports the change and whether it is significant):
  ```sh
  go test -run '^$' -bench . -benchmem -count 10 > old.txt   # on main
  go test -run '^$' -bench . -benchmem -count 10 > new.txt   # on your branch
  go run golang.org/x/perf/cmd/benchstat@latest old.txt new.txt
  ```
- **Python**: `--benchmark-autosave` on the first version, `--benchmark-compare` on the second.
- **JS**: `--json <file>` saves the results (`bun run bench:suite -- --json main.json`); `--filter <regex>` runs some groups only.
- **Rust**: `cargo bench` compares with the previous run automatically.
- **Zig**: `zig build bench` compares with the previous run; `zig build bench -- --save main` on the first version, `zig build bench -- --baseline main` on the second.

### Cold single-pass benchmarks

One timed pass without warm-up (JIT warm-up is included for JS), printing the same iterated / bulk table in every language. Expect noticeable run-to-run variation: run a few times, alternating between the versions you compare.

| Package | Command (from the package directory) | Notes |
| --- | --- | --- |
| Rust | `cargo run --example bench --release` | [`examples/bench.rs`](packages/rust/examples/bench.rs) |
| JS, Node | `bun run bench` | [`scripts/benchmark.mjs`](packages/js/scripts/benchmark.mjs) on the built package, also WASM and N-API rows |
| JS, Bun | `bun run bench:bun` | same script under Bun |
| Go | `go run ./bench/benchmark.go` | [`bench/benchmark.go`](packages/go/lipilekhika/bench/benchmark.go), `-iterations N` repeats it (times are **totals over all iterations**); `./bench/run_release.sh` runs a stripped build with the same flags |
| Python | `uv run python scripts/benchmark.py` | [`scripts/benchmark.py`](packages/python/scripts/benchmark.py) |

- **Iterated** transliterates each case on its own (with its options); **bulk** joins the cases of each script pair into one input (without options).

### PGO benchmarks

[`scripts/bench-pgo.sh`](scripts/bench-pgo.sh) (Linux only) compares standard release builds (`lto = true`, `codegen-units = 1`) against LLVM Profile-Guided Optimization (`-Cprofile-generate` / `llvm-profdata` / `-Cprofile-use`) in alternating rounds, pinned to a single CPU core (`PIN_CPU=0` by default). Requires `llvm-profdata` (system LLVM matching `rustc`, or `rustup component add llvm-tools`) and generated `test_data`:

```sh
./scripts/bench-pgo.sh                # rust, napi, and python
./scripts/bench-pgo.sh rust           # one or more targets: rust, napi, python
ROUNDS=3 PIN_CPU=0 ./scripts/bench-pgo.sh napi python
```

### Notes

- The JS benchmarks run the **built package** (`dist/esm`) under plain Node / Bun, the code a user of the package runs: each `bun run bench*` command first builds it (`bun run build:lib`), then runs the script in [`packages/js/scripts`](packages/js/scripts) (run the script directly to skip the build). They do not run the source with vite-node: it turns every import between files into a getter call, so the time depends on how the code is split into files (a refactor that only moved functions between files measured 30% slower, the built package was not slower).
- JS WASM / N-API numbers and Python run the rust build: rebuild it after rust changes (`./get_bindings.sh` in `packages/js`, `uvx maturin develop --release` in `packages/python`).
- Absolute times depend on the machine; compare versions on the same machine and report the relative change.

## Releasing

Every package and app except Go is released by its own GitHub Actions workflow, started by pushing a tag. The tag has to match the version in the version file, otherwise the workflow stops before it builds anything. The Go package has no workflow, its release is the tag itself: see [Go package](#go-package) below.

| What | Tag | Version in | Changelog | Workflow | Publishes to |
| --- | --- | --- | --- | --- | --- |
| JS package | `js-lib@v1.2.3` | `packages/js/package.json` | [`packages/js/CHANGELOG.md`](packages/js/CHANGELOG.md) | [`release_js.yml`](.github/workflows/release_js.yml) | npm (`lipilekhika`) |
| Rust crate | `rust-lib@v1.2.3` | `packages/rust/Cargo.toml` | [`packages/rust/CHANGELOG.md`](packages/rust/CHANGELOG.md) | [`release_rust.yml`](.github/workflows/release_rust.yml) | crates.io (`lipilekhika`), `parivartak` CLI binaries on the GitHub release |
| Zig package | `zig-lib@v1.2.3` | `packages/zig/build.zig.zon` (`.version`) | [`packages/zig/CHANGELOG.md`](packages/zig/CHANGELOG.md) | [`release_zig.yml`](.github/workflows/release_zig.yml) | the package tarball `lipilekhika-zig-v1.2.3.tar.gz` on the GitHub release (see [Zig package](#zig-package-release)) |
| Python package | `python-lib@v1.2.3` | `packages/python/pyproject.toml` | [`packages/python/CHANGELOG.md`](packages/python/CHANGELOG.md) | [`release_python.yml`](.github/workflows/release_python.yml) | PyPI (`lipilekhika`) |
| PC app | `pc-app@v1.2.3` | `desktop-client/Cargo.toml` | [`desktop-client/CHANGELOG.md`](desktop-client/CHANGELOG.md) | [`release_pc_app.yml`](.github/workflows/release_pc_app.yml) | Windows MSI and portable zip, Lipi Parivartaka for Linux and macOS, on the GitHub release |
| Mobile app (Android) | `mobile-app@v1.2.3` | `mobile-app/android/gradle.properties` (`app.versionName=1.2.3`, `app.versionCode=<build number>`) | [`mobile-app/CHANGELOG.md`](mobile-app/CHANGELOG.md) | [`release_mobile_app.yml`](.github/workflows/release_mobile_app.yml) | APKs (arm64-v8a, armeabi-v7a, x86_64, universal) on the GitHub release, the AAB as a run artifact |

npm, PyPI and crates.io are published with trusted publishing (OIDC), so there are no registry tokens to set up. The npm and PyPI publish jobs run in the `release` environment.

### Steps

1. **Bump the version** in the version file and give the changelog a section for it: `## js-lib@1.2.3`, `## rust-lib@1.2.3`, `## zig-lib@1.2.3`, `## python-lib@1.2.3`, `## pc-app@v1.2.3`, `## mobile-app@v1.2.3+<build number>`. For the mobile app, raise `app.versionCode` too (the build number after `+`). Commit this to `main`.

2. **Dry run (optional, recommended)**: start the workflow by hand with `dry_run`. It runs everything (tests, every build, the package checks) but publishes and uploads nothing:

   | Workflow | A dry run instead of publishing |
   | --- | --- |
   | JS | `npm publish --dry-run` |
   | Rust | `cargo publish --dry-run`, the `parivartak` binaries as run artifacts |
   | Zig | the package tarball as a run artifact (installed with `zig fetch` and tested first, like a real run) |
   | Python | `twine check --strict` on the wheels and the sdist (they stay as `wheels-*` run artifacts) |
   | PC app | the MSI as a run artifact |
   | Mobile app | no upload to the release (the APKs / AAB are run artifacts) |

   ```sh
   gh workflow run release_rust.yml -f tag=rust-lib@v1.2.3 -f dry_run=true
   ```

   All release workflows build the branch they are started from (`main` by default) during a dry run, so the tag does not have to exist yet. A real manual JS release (`dry_run: false`) builds the commit of the given tag. Pushing the tag starts the real release, so check the run it starts.

3. **Create the GitHub release** with the changelog section as its notes. This creates and pushes the tag, which starts the release workflow:

   ```sh
   # the changelog section of the version, followed by GitHub's generated list of merged PRs
   awk '/^## js-lib@1.2.3/{f=1;next} /^## /{if(f)exit} f' packages/js/CHANGELOG.md > /tmp/notes.md
   gh release create js-lib@v1.2.3 --generate-notes --notes-file /tmp/notes.md --target main
   ```

   The Rust, Zig, PC app and mobile app workflows upload their files to this release, so it has to exist (`gh release upload`). Create it this way instead of pushing only the tag.

4. **Watch the run** and check what it published:

   ```sh
   gh run list --workflow release_js.yml -L 1
   gh run watch <run id> --exit-status
   ```

   - npm: `npm view lipilekhika dist-tags` (npm can take a few minutes after the run to list the new version)
   - jsDelivr: after publishing to `latest`, the JS workflow purges jsDelivr's cache of the unversioned and `@latest` URLs (`https://cdn.jsdelivr.net/npm/lipilekhika`, `dist/esm/index.mjs`, ...) so they serve the new version right away. This is best effort: if the "Purge jsDelivr cache" step warns, run `node packages/js/scripts/purge_jsdelivr.mjs` (or paste the URLs from `--list` into the [purge tool](https://www.jsdelivr.com/tools/purge)). Without a purge these URLs can serve the old version for up to 7 days (jsDelivr caches version aliases like `latest` that long). jsDelivr rate-limits the purge API and says purge access is given on request (d@jsdelivr.com), so it may stop working without notice; the step then only warns.
   - PyPI: `https://pypi.org/project/lipilekhika/1.2.3/`
   - crates.io: `https://crates.io/crates/lipilekhika/1.2.3`
   - PC / mobile app: the files on the GitHub release (`gh release view pc-app@v1.2.3`)

### If a release run fails

Fix the cause on `main`, then run the workflow again by hand with the existing tag:

```sh
gh workflow run release_js.yml -f tag=js-lib@v1.2.3 -f npm_dist_tag=latest
```

- A registry does not take the same version twice. Running again only works if the failed run did not publish (a failure in a build or check job stops before publishing).
- A manual JS run publishes under the npm dist-tag `beta` unless you pass `npm_dist_tag=latest`. A run started by the tag uses `latest`, or `beta` for prerelease versions like `1.2.3-beta.1`.
- A manual JS run builds the commit of the tag, with the workflow file of the branch it is started from, so a fix to the workflow on `main` applies to a tag created before it. The other workflows build the branch they are started from (`--ref`, default `main`). Use `--ref <tag>` to build the tagged commit with the workflow file as it was at that tag.

### Go package

Go has no package registry to publish to: a version of the module is a git tag of this repo, and Go fetches the code of the tagged commit.

- **Module path**: `github.com/shubhattin/lipilekhika/packages/go/lipilekhika` (the `module` line of [`go.mod`](packages/go/lipilekhika/go.mod)), which is also the import path.
- **Tag**: the module is in a subdirectory, so its version tags carry the directory as a prefix: `packages/go/lipilekhika/v1.2.3`. A tag without the prefix (`v1.2.3`, `go-lib@v1.2.3`) is not seen by Go.
- **Version**: only the tag has it, `go.mod` has no version field. The changelog is [`packages/go/lipilekhika/CHANGELOG.md`](packages/go/lipilekhika/CHANGELOG.md).
- **Script data**: the module embeds `data/script_data.txt` (`//go:embed` in `data/embed.go`) along with `internal/scriptdata/script_list_gen.go`. They are committed, and the tagged commit is exactly what users download, nothing is built for them. `bun run make-script-data` regenerates them, and Go CI ([`go_ci.yml`](.github/workflows/go_ci.yml)) fails when they are out of date. So tag a commit of `main` whose Go CI passed.
- **Distribution**: on the first `go get` of a version, the Go module proxy (`proxy.golang.org`) downloads the tagged directory and keeps it, and the checksum database records its hash (users get it in `go.sum`). [pkg.go.dev](https://pkg.go.dev/github.com/shubhattin/lipilekhika/packages/go/lipilekhika) shows the documentation of the versions the proxy has.
- **A version can not be changed**: once the proxy has it, moving or re-creating the tag does not change what users get (and a direct download from git then fails the checksum check). Fix a bad release with a new version; a `retract` directive in `go.mod` marks the bad one.
- **Version numbers**: `v0.x.y` makes no compatibility promise. `v2.0.0` and later need the module path to end in `/v2` (`.../packages/go/lipilekhika/v2`), so go from `v0` to `v1`, not to `v2`.

Steps:

1. Give the changelog a section for the version (`## v1.2.3`), commit it to `main` and wait for Go CI to pass.

2. Tag that commit (an annotated tag, like the earlier ones) and push the tag:

   ```sh
   git tag -a packages/go/lipilekhika/v1.2.3 -m "packages/go/lipilekhika/v1.2.3"
   git push origin packages/go/lipilekhika/v1.2.3
   ```

3. GitHub release with the changelog section as its notes (only for the release notes, Go does not use it). Its title is the tag name, like the other releases:

   ```sh
   awk '/^## v1.2.3/{f=1;next} /^## /{if(f)exit} f' packages/go/lipilekhika/CHANGELOG.md > /tmp/notes.md
   gh release create packages/go/lipilekhika/v1.2.3 --verify-tag --generate-notes --notes-file /tmp/notes.md
   ```

4. Have the proxy fetch the version (otherwise the first user does that), then check it:

   ```sh
   GOPROXY=proxy.golang.org go list -m github.com/shubhattin/lipilekhika/packages/go/lipilekhika@v1.2.3
   curl https://proxy.golang.org/github.com/shubhattin/lipilekhika/packages/go/lipilekhika/@latest
   ```

   Then use it like a user, in an empty directory outside the repo:

   ```sh
   go mod init example.com/try
   go get github.com/shubhattin/lipilekhika/packages/go/lipilekhika@v1.2.3
   ```

### Zig package release

Zig has no package registry either: `zig fetch` downloads a tarball by URL and checks its hash. The package is in a subdirectory of this repo, and Zig needs `build.zig.zon` at the root of what it downloads, so a tarball of the repo or a `git+https://` URL does not work. Instead [`release_zig.yml`](.github/workflows/release_zig.yml) packs the `.paths` of [`build.zig.zon`](packages/zig/build.zig.zon) (`build.zig`, `build.zig.zon`, `src` with the committed `script_data.txt`, `LICENCE`, `README.md`) at the root of `lipilekhika-zig-v1.2.3.tar.gz`, always with the same bytes for a commit, and uploads it to the `zig-lib@v1.2.3` release. Before the upload it runs the tests (Debug and ReleaseSafe), then installs the tarball like a user (`zig fetch --save` in a new project) and builds and runs a test against it. The run summary shows the install command and the package hash.

- Follow the [steps](#steps) above with the tag `zig-lib@v1.2.3` (the `.version` of `build.zig.zon`, `## zig-lib@1.2.3` in [`packages/zig/CHANGELOG.md`](packages/zig/CHANGELOG.md)). Create the GitHub release with `--latest=false`, so the PC app release stays the one GitHub shows as latest.
- **A version can not be changed**: users pin the hash of the tarball in their `build.zig.zon`, so a re-uploaded tarball with other bytes fails their build. Fix a bad release with a new version.
- Users install with:

  ```sh
  zig fetch --save=lipilekhika https://github.com/shubhattin/lipilekhika/releases/download/zig-lib%40v1.2.3/lipilekhika-zig-v1.2.3.tar.gz
  ```

### Build tools

The release workflows pin the versions of the tools that build the native code: `@napi-rs/cli` (in `packages/js/binding/gen_node_bind.sh`), `ziglang`, `cargo-zigbuild`, `flutter_rust_bridge_codegen`, Flutter and `cargo-ndk`. Without a pin, a new release of one of them can break the build of a commit that built before. Update a pin on purpose, and dry-run the release workflow afterwards. `FRB_CODEGEN_VERSION` has to match the `flutter_rust_bridge` version in `packages/dart/binding/Cargo.toml` (in `dart_ci.yml`, and in the old Flutter workflow `mobile-app/flutter/release_mobile_app.yml`).

## Questions & issues

**Repository**: [github.com/shubhattin/lipilekhika](https://github.com/shubhattin/lipilekhika) · **Issues**: [Report here](https://github.com/shubhattin/lipilekhika/issues)
