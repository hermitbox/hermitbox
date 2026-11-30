#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
set -eu
. ./scripts/watch-build.sh
mkdir -p .hermitbox
source_checksums() {
  find . \( -path './.hermitbox' -o -path './bin' -o -path './obj' -o -path './.git' \) -prune -o -type f \
    \( -name '*.cs' -o -name '*.csproj' -o -name '*.json' \) -exec cksum {} \;
}
build_project() {
  rm -rf .hermitbox/out.next &&
    dotnet build --no-restore --output .hermitbox/out.next &&
    rm -rf .hermitbox/out && mv .hermitbox/out.next .hermitbox/out
}
watch_build "${1-}" dotnet .hermitbox/out/Project.dll
