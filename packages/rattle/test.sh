#!/usr/bin/env bash
# Runs the tests of the package, each in a process of its own (a panic aborts in Rattle):
# `./test.sh [-O3]`. They read the repo's `test_data` (`bun run gen:test-data`).
#
# `rattle build` has no tests, so this runs the compiler's steps as upstream's `rattle_test` does.
set -euo pipefail
cd "$(dirname "$0")"
lib=${RATTLE_LIB:-$HOME/.local/share/rattle/lib}
out=build/tests
mkdir -p $out
level=("$@")

library=(core os access heap global alloc std)
exports=() bodies=() objects=()
for crate in "${library[@]}"; do
  exports+=("$lib/$crate.rtg")
  bodies+=("$lib/$crate.rtb")
  objects+=("$lib/$crate.rts")
done

# compile NAME ROOT DEPENDENCIES [OPTION]...
compile() {
  local name=$1 root=$2 deps=$3 dep path
  shift 3
  local interfaces=() layouts=()
  for dep in $deps; do
    path=$lib/$dep
    [ -e "$path.rti" ] || path=$out/$dep
    interfaces+=(--interface "$path.rti")
    layouts+=(--codegen-interface "$path.rtc")
  done
  local step=(--crate-name "$name" "$@" "${interfaces[@]}")
  rattle interface "${step[@]}" "${layouts[@]}" --codegen-output "$out/$name.rtc" --output "$out/$name.rti" "$root"
  rattle bodies "${step[@]}" "${layouts[@]}" --export-output "$out/$name.rtg" --output "$out/$name.rtb" "$root"
  # (at O3 it reads the bodies of the crates below, else what they export)
  local below=("${exports[@]}")
  [ ${#level[@]} = 0 ] || below=("${bodies[@]}")
  rattle object --crate-name "$name" "${level[@]}" --output "$out/$name.rts" "$out/$name.rtb" "${below[@]}"
  exports+=("$out/$name.rtg")
  bodies+=("$out/$name.rtb")
  objects+=("$out/$name.rts")
  if [ "$name" = lipilekhika ]; then
    rattle test-list "${step[@]}" "${layouts[@]}" --output "$out/list" "$root"
  fi
}

compile test_data test_data/src/lib.rs "core alloc std"
compile kernel kernel/src/lib.rt "core alloc std"
compile lipilekhika src/lib.rs "core alloc std kernel test_data" --tests --feature lipilekhika/std
compile harness harness/plain.rt "core std lipilekhika"
rattle link --unproved --crate-name harness --output "$out/run" "${objects[@]}"

passed=0 failed=0
while read -r id name _; do
  status=0
  { "$out/run" "$id" > "$out/log" 2>&1; } 2> /dev/null || status=$?
  # (what the harness exits with after a test that returned)
  if [ $status = 50 ]; then
    echo "ok     $name"
    passed=$((passed + 1))
  else
    echo "FAILED $name (status $status)"
    tail -n 20 "$out/log"
    failed=$((failed + 1))
  fi
done < "$out/list"
echo "$passed passed, $failed failed"
[ $failed = 0 ]
