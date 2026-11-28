#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
set -eu
case "$(uname -m)" in
  x86_64) arch=x64; checksum=eb6728e77c576a35162c122c45ccadf224d89ff00abc8dae46cc2897c6002d7c ;;
  aarch64) arch=arm64; checksum=33c37be234ba8bee041961047b19160f4d7d0f164e8e246f78bdd10feff148b3 ;;
  *) echo 'The chat SDK requires Linux amd64 or arm64.' >&2; exit 1 ;;
esac
if test -x .hermitbox/node/bin/node; then .hermitbox/node/bin/node --version; exit; fi
mkdir -p .hermitbox
stage=$(mktemp -d .hermitbox/node.XXXXXX)
trap 'rm -rf "$stage"' EXIT
curl --fail --location --retry 3 --output "$stage/node.tgz" "https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-$arch.tar.gz"
(cd "$stage" && printf '%s  node.tgz\n' "$checksum" | sha256sum -c -)
mkdir "$stage/runtime"
tar -xzf "$stage/node.tgz" --no-same-owner --strip-components=1 -C "$stage/runtime"
mv "$stage/runtime" .hermitbox/node
