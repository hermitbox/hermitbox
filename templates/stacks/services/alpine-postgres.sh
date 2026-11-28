#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# The musl release includes its matching shared libraries and documentation.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if test -x "$root/postgres/bin/postgres"; then exit; fi
case "$(uname -m)" in
  x86_64) arch=amd64; apk_arch=x86_64; nss_sha=facab8a797560697971952bf63b674779c20f10e1248ca42428eab7fdc3c159f ;;
  aarch64) arch=arm64; apk_arch=aarch64; nss_sha=341386193525e21a673f4371160336096cec4685688f7936d64979a3b478c3ee ;;
  *) echo 'PostgreSQL requires Linux amd64 or arm64.' >&2; exit 1 ;;
esac
read -r url checksum < "$root/postgres-$arch.pin"
stage=$(mktemp -d "$root/.postgres-XXXXXX")
trap 'rm -rf "$stage"' EXIT
"$root/runtime/node" --use-env-proxy --use-system-ca "$root/download.cjs" "$url" "$checksum" "$stage/postgres.tgz"
mkdir "$stage/release"
# The server can run as a different UID from the warmer. Restore its public program modes.
(umask 022; tar -xzof "$stage/postgres.tgz" -C "$stage/release" --strip-components 1)
nss_url="https://dl-cdn.alpinelinux.org/alpine/v3.24/community/$apk_arch/nss_wrapper-1.1.12-r1.apk"
"$root/runtime/node" --use-env-proxy --use-system-ca "$root/download.cjs" "$nss_url" "$nss_sha" "$stage/nss.apk"
/sbin/apk verify "$stage/nss.apk"
mkdir "$stage/release/nss"
(umask 022; /sbin/apk extract --no-chown --destination "$stage/release/nss" "$stage/nss.apk")
test -f "$stage/release/nss/usr/lib/libnss_wrapper.so"
# Alpine's binary package omits the upstream copyright text. Keep the exact corresponding source.
"$root/runtime/node" --use-env-proxy --use-system-ca "$root/download.cjs" \
  https://ftp.samba.org/pub/cwrap/nss_wrapper-1.1.12.tar.gz \
  cdd060ff09c03b7da2d30b0cb5ad3475234d438aea27903db25c2f16f5702186 \
  "$stage/release/nss/nss_wrapper-1.1.12.tar.gz"
chmod 755 "$stage/release" "$stage/release/nss"
"$stage/release/bin/postgres" --version
mv "$stage/release" "$root/postgres"
