#!/bin/bash
# Checks the library as other projects get it: `find_package` after an install, `FetchContent` as a shared
# library, and the files of the release (`amalgamate.ts`), in C and C++.
#
#   ./scripts/check_install.sh <build folder>
set -e
cd "$(dirname "$0")/.."
SOURCE=$PWD
BUILD=$(cd "$1" && pwd)
WORK=$BUILD/check_install
rm -rf "$WORK"
mkdir -p "$WORK"/{installed,fetched,files}
CC=${CC:-cc}
CXX=${CXX:-c++}

cat > "$WORK/main.c" <<'EOF'
#include <stdio.h>
#include <lipilekhika.h>

int main(void) {
  lipi_buffer out = {0};
  lipi_status status = lipi_transliterate("namaste", LIPI_NUL_TERMINATED, LIPI_SCRIPT_NORMAL,
                                          LIPI_SCRIPT_DEVANAGARI, 0, &out);
  if (status != LIPI_OK) return 1;
  puts(out.data);
  lipi_buffer_free(&out);
  return 0;
}
EOF
cat > "$WORK/main.cpp" <<'EOF'
#include <iostream>
#include <lipilekhika.hpp>

int main() {
  std::cout << lipilekhika::transliterate("namaste", LIPI_SCRIPT_NORMAL, LIPI_SCRIPT_DEVANAGARI)
            << std::endl;
}
EOF
check() {
  local output
  output=$("$2")
  if [[ "$output" != "नमस्ते" ]]; then
    echo "$1: got '$output'" >&2
    exit 1
  fi
  echo "ok $1"
}

project() {
  cp "$WORK/main.c" "$WORK/$1/"
  cat > "$WORK/$1/CMakeLists.txt" <<EOF
cmake_minimum_required(VERSION 3.21)
project(consumer C)
$2
add_executable(consumer main.c)
target_link_libraries(consumer PRIVATE lipilekhika::lipilekhika)
EOF
  cmake -S "$WORK/$1" -B "$WORK/$1/build" "${@:3}" > /dev/null
  cmake --build "$WORK/$1/build" > /dev/null
  check "$1" "$WORK/$1/build/consumer"
}

cmake --install "$BUILD" --prefix "$WORK/prefix" > /dev/null
project installed "find_package(lipilekhika 0.1 REQUIRED)" "-DCMAKE_PREFIX_PATH=$WORK/prefix"
project fetched "include(FetchContent)
FetchContent_Declare(lipilekhika SOURCE_DIR $SOURCE)
FetchContent_MakeAvailable(lipilekhika)" -DBUILD_SHARED_LIBS=ON

bun scripts/amalgamate.ts "$WORK/files" > /dev/null
cd "$WORK/files"
$CC -std=c11 -O2 -Wall -Wextra -Werror -I. ../main.c lipilekhika.c -o c
check "files, C" ./c
$CC -std=c11 -O2 -I. -c lipilekhika.c -o lipilekhika.o
$CXX -std=c++17 -O2 -Wall -Wextra -Werror -I. ../main.cpp lipilekhika.o -o cpp
check "files, C++" ./cpp
