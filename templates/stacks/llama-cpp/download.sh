#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
set -eu
if test -f model.gguf && sha256sum -c model.sha256 >/dev/null 2>&1; then exit 0; fi
mkdir -p .hermitbox
stage=$(mktemp -d .hermitbox/model.XXXXXX)
trap 'rm -rf "$stage"' EXIT
curl --fail --location --retry 3 --output "$stage/model.gguf" "$(cat model.url)"
(cd "$stage" && sha256sum -c ../../model.sha256)
mv "$stage/model.gguf" model.gguf
