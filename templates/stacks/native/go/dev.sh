#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
set -eu
. ./scripts/watch-build.sh
mkdir -p .hermitbox/bin
source_checksums() {
  find . -path './.hermitbox' -prune -o -type f \( -name '*.go' -o -name go.mod -o -name go.sum \) -exec cksum {} \;
}
build_project() {
  go build -o .hermitbox/bin/server.next . && mv .hermitbox/bin/server.next .hermitbox/bin/server
}
watch_build "${1-}" .hermitbox/bin/server
