#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
set -eu
cd /data/.hermitbox/services
if [ -x runtime/node ]; then exit 0; fi
arch=$(dpkg --print-architecture)
stage=$(mktemp -d .runtime-XXXXXX)
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/runtime"
set --
if [ -n "${SSL_CERT_FILE:-}" ]; then
  set -- -o "Acquire::https::CaInfo=$SSL_CERT_FILE"
elif [ -s certificate-path ]; then
  read -r certificates < certificate-path
  set -- -o "Acquire::https::CaInfo=$certificates"
fi
read -r url sha < "node-$arch.pin"
/usr/lib/apt/apt-helper "$@" download-file "$url" "$stage/node.tar.xz" "SHA256:$sha"
/usr/lib/apt/apt-helper cat-file "$stage/node.tar.xz" | tar -xf - -C "$stage" --wildcards 'node-*/bin/node' 'node-*/LICENSE'
mv "$stage"/node-*/bin/node "$stage"/node-*/LICENSE "$stage/runtime/"
if [ -f "nss-$arch.pin" ]; then
  read -r url sha < "nss-$arch.pin"
  /usr/lib/apt/apt-helper "$@" download-file "$url" "$stage/nss.deb" "SHA256:$sha"
  dpkg-deb --extract "$stage/nss.deb" "$stage/runtime/nss"
fi
"$stage/runtime/node" --version
chmod 755 "$stage/runtime"
mv "$stage/runtime" runtime
