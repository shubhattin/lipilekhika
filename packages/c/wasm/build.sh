#!/bin/bash
# Builds the library as WebAssembly: build/wasm/lipilekhika-c.wasm, and -cpp.wasm (the same source
# compiled as C++). Needs Zig (its `zig cc` has the linker and libc for WASM), and wasm-opt (binaryen)
# to make it a bit smaller and faster.
set -e
cd "$(dirname "$0")/.."
OUT=build/wasm
mkdir -p $OUT

# (-Os is 8 KB smaller than -O2 and about 2% slower: what has to be inlined says so in the source)
FLAGS=(-target wasm32-wasi -Os -flto -DNDEBUG -Iinclude -mexec-model=reactor -fno-stack-protector
  -Wl,--no-entry -Wl,--strip-all -Wl,--gc-sections -Wl,-z,stack-size=65536)
zig cc -std=c11 "${FLAGS[@]}" wasm/lipi_wasm.c -o $OUT/lipilekhika-c.wasm
zig c++ -x c++ -std=c++17 -fno-exceptions -fno-rtti "${FLAGS[@]}" wasm/lipi_wasm.c \
  -o $OUT/lipilekhika-cpp.wasm

if command -v wasm-opt > /dev/null; then
  for file in $OUT/lipilekhika-{c,cpp}.wasm; do
    wasm-opt -O3 --converge --strip-producers --strip-target-features --enable-bulk-memory \
      --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals "$file" -o "$file"
  done
else
  echo "warning: wasm-opt not found, the files are not optimized further" >&2
fi
ls -l $OUT/*.wasm
