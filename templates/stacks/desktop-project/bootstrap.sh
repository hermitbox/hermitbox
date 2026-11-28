#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
set -eu
directory="$PWD/.hermitbox/desktop"
mkdir -p "$directory"
stage=$(mktemp -d "$directory/fetch-XXXXXX")
trap 'rm -rf "$stage"' EXIT
case "$(dpkg --print-architecture)" in
  amd64) set -- $(cat .desktop-python-amd64) ;;
  arm64) set -- $(cat .desktop-python-arm64) ;;
  *) echo "This desktop requires an amd64 or arm64 guest" >&2; exit 1 ;;
esac
if [ ! -f "$directory/python/PYTHON.json" ]; then
  /usr/lib/apt/apt-helper -o "Acquire::https::CaInfo=${SSL_CERT_FILE:-$PWD/.desktop-roots.pem}" download-file "$1" "$stage/python.tar.zst" "SHA256:$2"
  /usr/lib/apt/apt-helper cat-file "$stage/python.tar.zst" | tar -xf - -C "$stage" python/install python/licenses python/PYTHON.json
  mv "$stage/python/licenses" "$stage/python/PYTHON.json" "$stage/python/install/"
  mv "$stage/python/install" "$directory/python"
fi
SSL_CERT_FILE="${SSL_CERT_FILE:-$PWD/.desktop-roots.pem}" "$directory/python/bin/python3" prepare.py
