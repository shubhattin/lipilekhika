#!/usr/bin/env bash
# Compare baseline (release LTO + cgu=1) vs LLVM PGO builds on the same machine.
#
# Usage:
#   ./scripts/bench-pgo.sh                # run rust, napi, and python
#   ./scripts/bench-pgo.sh rust           # run one or more targets
#   ./scripts/bench-pgo.sh napi python
#
# Environment overrides:
#   PIN_CPU=0     Pin benchmark processes to this CPU core via `taskset` (empty to disable)
#   ROUNDS=2      Number of alternating base/pgo rounds per target
#
# Requirements:
#   - `llvm-profdata` (system LLVM matching rustc, or `rustup component add llvm-tools`)
#   - `test_data` generated (`bun run gen:test-data`)
#   - For `napi`: `packages/js` built (`bun run build:lib`) and native `.node` built
#   - For `python`: `packages/python/.venv` synced (`uv sync`) with editable extension built

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PIN_CPU="${PIN_CPU-0}"
ROUNDS="${ROUNDS:-2}"

usage() {
  sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

TARGETS=("$@")
if [[ ${#TARGETS[@]} -eq 0 ]]; then
  TARGETS=(rust napi python)
fi

find_llvm_profdata() {
  if command -v llvm-profdata >/dev/null 2>&1; then
    command -v llvm-profdata
    return
  fi
  local sysroot
  sysroot="$(rustc --print sysroot)"
  local found
  found="$(find "$sysroot/lib/rustlib" -name llvm-profdata -type f 2>/dev/null | head -n 1 || true)"
  if [[ -n "$found" ]]; then
    echo "$found"
    return
  fi
  echo "error: llvm-profdata not found. Install system llvm or run: rustup component add llvm-tools" >&2
  exit 1
}

LLVM_PROFDATA="$(find_llvm_profdata)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lipi-pgo.XXXXXX")"
PY_SO_PATH=""
PY_SO_BACKUP=""

cleanup() {
  if [[ -n "$PY_SO_BACKUP" && -f "$PY_SO_BACKUP" && -n "$PY_SO_PATH" ]]; then
    cp "$PY_SO_BACKUP" "$PY_SO_PATH"
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

run_pinned() {
  if [[ -n "$PIN_CPU" ]] && command -v taskset >/dev/null 2>&1; then
    taskset -c "$PIN_CPU" "$@"
  else
    "$@"
  fi
}

bench_rust() {
  echo "============================================================"
  echo " Rust core (Criterion): baseline vs PGO"
  echo "============================================================"
  local prof_dir="$TMP_DIR/rust-prof"
  local profdata="$TMP_DIR/rust.profdata"
  mkdir -p "$prof_dir"

  CARGO_TARGET_DIR="$TMP_DIR/rust-base" \
    cargo bench --manifest-path "$REPO_ROOT/packages/rust/Cargo.toml" --bench benchmark --no-run
  local base_bin
  base_bin="$(find "$TMP_DIR/rust-base" -type f -executable -name 'benchmark-*' ! -name '*.d' | head -n 1)"

  CARGO_TARGET_DIR="$TMP_DIR/rust-gen" \
    RUSTFLAGS="-Cprofile-generate=$prof_dir" \
    cargo bench --manifest-path "$REPO_ROOT/packages/rust/Cargo.toml" --bench benchmark --no-run
  local gen_bin
  gen_bin="$(find "$TMP_DIR/rust-gen" -type f -executable -name 'benchmark-*' ! -name '*.d' | head -n 1)"

  "$gen_bin" --bench --quick \
    "^(transliteration_all_cases|typing_emulation_normal_to_others|typing_emulation_typing_cases)$" >/dev/null
  "$LLVM_PROFDATA" merge -o "$profdata" "$prof_dir"

  CARGO_TARGET_DIR="$TMP_DIR/rust-use" \
    RUSTFLAGS="-Cprofile-use=$profdata" \
    cargo bench --manifest-path "$REPO_ROOT/packages/rust/Cargo.toml" --bench benchmark --no-run
  local pgo_bin
  pgo_bin="$(find "$TMP_DIR/rust-use" -type f -executable -name 'benchmark-*' ! -name '*.d' | head -n 1)"

  for ((r = 1; r <= ROUNDS; r++)); do
    echo "--- Rust Round $r: BASE ---"
    run_pinned "$base_bin" --bench --warm-up-time 1 --measurement-time 3 --sample-size 20 \
      "^(transliteration_all_cases|typing_emulation_normal_to_others|typing_emulation_typing_cases)$" \
      | grep -E "time:|^(transliteration|typing)"
    echo "--- Rust Round $r: PGO ---"
    run_pinned "$pgo_bin" --bench --warm-up-time 1 --measurement-time 3 --sample-size 20 \
      "^(transliteration_all_cases|typing_emulation_normal_to_others|typing_emulation_typing_cases)$" \
      | grep -E "time:|^(transliteration|typing)"
  done
}

bench_napi() {
  echo "============================================================"
  echo " N-API (Node mitata): baseline vs PGO"
  echo "============================================================"
  local prof_dir="$TMP_DIR/napi-prof"
  local profdata="$TMP_DIR/napi.profdata"
  mkdir -p "$prof_dir"

  CARGO_TARGET_DIR="$TMP_DIR/napi-base" \
    cargo build --release --manifest-path "$REPO_ROOT/packages/js/binding/Cargo.toml"
  local base_so="$TMP_DIR/napi-base.node"
  cp "$TMP_DIR/napi-base/release/libnode_binding.so" "$base_so"

  CARGO_TARGET_DIR="$TMP_DIR/napi-gen" \
    RUSTFLAGS="-Cprofile-generate=$prof_dir" \
    cargo build --release --manifest-path "$REPO_ROOT/packages/js/binding/Cargo.toml"
  local gen_so="$TMP_DIR/napi-gen.node"
  cp "$TMP_DIR/napi-gen/release/libnode_binding.so" "$gen_so"

  (
    cd "$REPO_ROOT"
    LIPILEKHIKA_NATIVE_LIBRARY_PATH="$gen_so" node -e "
      import('./packages/js/scripts/bench_common.mjs').then(async ({ load_lib, load_transliteration_cases, load_typing_cases, emulate_typing }) => {
        const { node } = await load_lib();
        await node.preloadNode();
        const tr = load_transliteration_cases().filter((c) => !c.todo);
        const ty = load_typing_cases().filter((c) => !c.todo);
        const norm = tr.filter((c) => c.from === 'Normal');
        for (let i = 0; i < 3; i++) {
          for (const c of tr) await node.transliterate_node(c.input, c.from, c.to, c.options ?? undefined);
        }
        for (const c of norm) await emulate_typing(node.createTypingContext, c.input, c.to);
        for (const c of ty) await emulate_typing(node.createTypingContext, c.text, c.script, c.options);
      });
    "
  )
  "$LLVM_PROFDATA" merge -o "$profdata" "$prof_dir"

  CARGO_TARGET_DIR="$TMP_DIR/napi-use" \
    RUSTFLAGS="-Cprofile-use=$profdata" \
    cargo build --release --manifest-path "$REPO_ROOT/packages/js/binding/Cargo.toml"
  local pgo_so="$TMP_DIR/napi-pgo.node"
  cp "$TMP_DIR/napi-use/release/libnode_binding.so" "$pgo_so"

  for ((r = 1; r <= ROUNDS; r++)); do
    for kind in base pgo; do
      local lib="$base_so"
      [[ "$kind" == "pgo" ]] && lib="$pgo_so"
      echo "--- N-API Node Round $r: ${kind^^} ---"
      (
        cd "$REPO_ROOT/packages/js"
        LIPILEKHIKA_NATIVE_LIBRARY_PATH="$lib" run_pinned node scripts/bench_suite.mjs \
          | grep -E "^•|^napi "
      )
    done
  done
}

bench_python() {
  echo "============================================================"
  echo " Python (PyO3 pytest-benchmark): baseline vs PGO"
  echo "============================================================"
  local py_bin="$REPO_ROOT/packages/python/.venv/bin/python"
  if [[ ! -x "$py_bin" ]]; then
    echo "error: $py_bin not found (run 'uv sync' in packages/python first)" >&2
    exit 1
  fi
  PY_SO_PATH="$(ls "$REPO_ROOT"/packages/python/lipilekhika/_lipilekhika*.so 2>/dev/null | head -n 1 || true)"
  if [[ -z "$PY_SO_PATH" ]]; then
    echo "error: editable Python extension not found (run 'maturin develop --release' in packages/python first)" >&2
    exit 1
  fi
  PY_SO_BACKUP="$TMP_DIR/py-orig.so"
  cp "$PY_SO_PATH" "$PY_SO_BACKUP"

  local prof_dir="$TMP_DIR/py-prof"
  local profdata="$TMP_DIR/py.profdata"
  mkdir -p "$prof_dir"

  PYO3_PYTHON="$py_bin" CARGO_TARGET_DIR="$TMP_DIR/py-base" \
    cargo build --release --manifest-path "$REPO_ROOT/packages/python/binding/Cargo.toml"
  local base_so="$TMP_DIR/py-base.so"
  cp "$TMP_DIR/py-base/release/lib_lipilekhika.so" "$base_so"

  PYO3_PYTHON="$py_bin" CARGO_TARGET_DIR="$TMP_DIR/py-gen" \
    RUSTFLAGS="-Cprofile-generate=$prof_dir" \
    cargo build --release --manifest-path "$REPO_ROOT/packages/python/binding/Cargo.toml"
  cp "$TMP_DIR/py-gen/release/lib_lipilekhika.so" "$PY_SO_PATH"

  (cd "$REPO_ROOT/packages/python" && uv run pytest benchmarks/bench_lipilekhika.py --benchmark-disable -q)
  "$LLVM_PROFDATA" merge -o "$profdata" "$prof_dir"

  PYO3_PYTHON="$py_bin" CARGO_TARGET_DIR="$TMP_DIR/py-use" \
    RUSTFLAGS="-Cprofile-use=$profdata" \
    cargo build --release --manifest-path "$REPO_ROOT/packages/python/binding/Cargo.toml"
  local pgo_so="$TMP_DIR/py-pgo.so"
  cp "$TMP_DIR/py-use/release/lib_lipilekhika.so" "$pgo_so"

  for ((r = 1; r <= ROUNDS; r++)); do
    for kind in base pgo; do
      local lib="$base_so"
      [[ "$kind" == "pgo" ]] && lib="$pgo_so"
      cp "$lib" "$PY_SO_PATH"
      echo "--- Python Round $r: ${kind^^} ---"
      (
        cd "$REPO_ROOT/packages/python"
        run_pinned uv run pytest benchmarks/bench_lipilekhika.py \
          --benchmark-only --benchmark-columns=min,median,mean,iqr,rounds \
          | grep -E "^test_"
      )
    done
  done

  cp "$PY_SO_BACKUP" "$PY_SO_PATH"
  PY_SO_BACKUP=""
}

for target in "${TARGETS[@]}"; do
  case "$target" in
    rust) bench_rust ;;
    napi) bench_napi ;;
    python) bench_python ;;
    all)
      bench_rust
      bench_napi
      bench_python
      ;;
    *)
      echo "Unknown target: $target (expected: rust, napi, python, all)" >&2
      exit 1
      ;;
  esac
done
