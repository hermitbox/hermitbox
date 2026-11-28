#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
set -eu
. ./scripts/watch-build.sh
source_checksums() {
  find . \( -path './.hermitbox' -o -path './target' -o -path './.git' \) -prune -o -type f \
    \( -path './src/*' -o -name '*.rs' -o -name Cargo.toml -o -name Cargo.lock \) -exec cksum {} \;
}
build_project() {
  cargo build --locked
}
watch_build "${1-}" target/debug/server
