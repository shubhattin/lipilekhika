#!/bin/bash

set -e

# Inlines less than the default of `opt-level = 2` (225): 7 KB smaller at the same speed.
RUSTFLAGS="${RUSTFLAGS:-} -Cllvm-args=-inline-threshold=100" \
  wasm-pack build --profile wasm-release --target web --no-opt

WASM_OPT="$(
  command -v wasm-opt || {
    for cache_dir in "${HOME}/.cache/.wasm-pack" "${HOME}/Library/Caches/.wasm-pack"; do
      if [[ -d "$cache_dir" ]]; then
        find "$cache_dir" -name wasm-opt -type f 2>/dev/null
      fi
    done | sort -V | tail -n 1
  } || true
)"

if [[ -n "$WASM_OPT" ]]; then
  # Speed-oriented wasm-opt pass (-O3); skip -Oz to avoid trading runtime perf for size.
  echo "Optimizing with $WASM_OPT -O3..."
  "$WASM_OPT" -O3 --converge --strip-producers --strip-target-features pkg/lipilekhika_wasm_bg.wasm -o pkg/lipilekhika_wasm_bg.wasm
elif [[ -n "${CI:-}" ]]; then
  echo "error: wasm-opt not found in CI (expected in PATH or wasm-pack cache)" >&2
  exit 1
else
  echo "warning: wasm-opt not found; skipping -O3 post-pass" >&2
fi

du -sh pkg/lipilekhika_wasm_bg.wasm
