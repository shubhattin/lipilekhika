#!/bin/bash

set -e

wasm-pack build --profile wasm-release --target web

WASM_OPT="$(command -v wasm-opt || find "${HOME}/.cache/.wasm-pack" -name wasm-opt -type f 2>/dev/null | head -n 1 || true)"
if [[ -n "$WASM_OPT" ]]; then
  # Speed-oriented wasm-opt pass (-O3); skip -Oz to avoid trading runtime perf for size.
  "$WASM_OPT" -O3 pkg/lipilekhika_wasm_bg.wasm -o pkg/lipilekhika_wasm_bg.wasm
fi

du -sh pkg/lipilekhika_wasm_bg.wasm
