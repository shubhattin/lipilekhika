#!/usr/bin/env bash
# Builds a program that uses the package: `./build.sh NAME [OPTION]...` compiles `programs/NAME`
# to `build/NAME`. The options go to `rattle build`, such as `-O3`.
#
# No proof is checked here (`--unproved`), see README.md for that.
set -euo pipefail
cd "$(dirname "$0")"
name=$1
shift
lib=${RATTLE_LIB:-$HOME/.local/share/rattle/lib}
mkdir -p build
library=()
for crate in core os access heap global alloc std; do library+=("$crate=$lib/$crate.rti"); done
rattle build --unproved --crate-name "$name" --output "build/$name" \
  --library-crates core,os,access,heap,global,alloc,std "$@" "${library[@]}" \
  kernel=kernel/src/lib.rt,core,alloc,std \
  lipilekhika=src/lib.rs,core,alloc,std,kernel test_data=test_data/src/lib.rs,core,alloc,std \
  "$name=programs/$name/src/main.rs,core,alloc,std,lipilekhika,test_data"
