#!/usr/bin/env bash
# Checks proofs: `./prove.sh build //proved/...`, or any other Bazel command.
#
# It needs Rattle's source (`RATTLE_SRC`, its `rattle` folder with the compiler in `build/rattle`)
# and Bazelisk (`BAZEL`). The first run also proves Rattle's standard library, which takes a while.
set -euo pipefail
cd "$(dirname "$0")"
source=${RATTLE_SRC:-$HOME/.cache/rattle-src/rattle}
bazel=${BAZEL:-$HOME/.local/share/rattle-tools/bazelisk}
command=$1
shift
# A proof that runs out of memory is stopped, and not the rest of the machine.
limit=()
if command -v systemd-run > /dev/null; then
  limit=(systemd-run --user --scope --quiet -p "MemoryMax=${MEMORY_MAX:-11G}" nice -n 10)
fi
exec "${limit[@]}" "$bazel" "$command" --override_module="rattle=$source" \
  --local_resources=memory="${MEMORY_MB:-8500}" "$@"
