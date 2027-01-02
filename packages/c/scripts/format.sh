#!/bin/bash
# Formats the package (`--check`: only checks it), with the same version of clang-format everywhere.
cd "$(dirname "$0")/.."
ARGS=(-i)
if [[ "$1" == "--check" ]]; then ARGS=(--dry-run --Werror); fi
uvx clang-format@23.1.8 "${ARGS[@]}" include/lipilekhika.{h,hpp} src/*.[ch] tests/*.{c,h,cpp} bench/*.c wasm/*.c
