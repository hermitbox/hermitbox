#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Keep the app's loader and libraries unchanged when running the musl service supervisor.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if test -x "$root/runtime/node"; then exit; fi
case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64) arch=arm64 ;;
  *) echo 'The service runtime requires Linux amd64 or arm64.' >&2; exit 1 ;;
esac
stage=$(mktemp -d "$root/.node-XXXXXX")
trap 'rm -rf "$stage"' EXIT
downloader=wget
proxy=${https_proxy:-${HTTPS_PROXY:-${http_proxy:-${HTTP_PROXY:-}}}}
if test -n "$proxy"; then
  # GNU wget consumes lowercase proxy names even when the operator supplied uppercase names.
  export https_proxy="$proxy"
  export http_proxy="${http_proxy:-${HTTP_PROXY:-$proxy}}"
  export no_proxy="${no_proxy:-${NO_PROXY:-}}"
  # BusyBox wget cannot negotiate a CONNECT tunnel on these images. apk can fetch its
  # signed GNU wget packages through the operator's proxy without installing them system-wide.
  mkdir "$stage/apks" "$stage/wget"
  set --
  while read -r package version digest; do
    set -- "$@" "$package=$version"
  done < "$root/wget-$arch.pins"
  /sbin/apk --no-cache --repositories-file /dev/null \
    --repository https://dl-cdn.alpinelinux.org/alpine/v3.24/main \
    fetch --recursive --output "$stage/apks" "$@"
  expected=$#
  set -- "$stage"/apks/*.apk
  test "$#" -eq "$expected" || { echo 'Unexpected wget package closure' >&2; exit 1; }
  while read -r package version digest; do
    archive="$stage/apks/$package-$version.apk"
    printf '%s  %s\n' "$digest" "$archive" | sha256sum -c -
    # The caller's loader already provides musl. Keep this bootstrap local to GNU wget.
    if [ "$package" != musl ]; then
      /sbin/apk extract --no-chown --destination "$stage/wget" "$archive"
    fi
  done < "$root/wget-$arch.pins"
  downloader="$stage/wget/usr/bin/wget"
fi
fetch() {
  read -r url checksum < "$1"
  LD_LIBRARY_PATH="$stage/wget/usr/lib" "$downloader" -q -O "$2" "$url"
  printf '%s  %s\n' "$checksum" "$2" | sha256sum -c -
}
fetch "$root/node-$arch.pin" "$stage/node.tgz"
mkdir -p "$stage/release" "$stage/runtime/lib" "$stage/runtime/licenses"
(umask 022; tar -xzof "$stage/node.tgz" -C "$stage/release" \
  usr/local/bin/node usr/lib/libgcc_s.so.1 usr/lib/libstdc++.so.6 usr/lib/libstdc++.so.6.0.34)
mv "$stage/release/usr/local/bin/node" "$stage/runtime/node.bin"
mv "$stage"/release/usr/lib/* "$stage/runtime/lib/"
for notice in node-license gcc-license gcc-runtime-exception; do
  fetch "$root/$notice.pin" "$stage/runtime/licenses/$notice"
done
cat > "$stage/runtime/node" <<'SCRIPT'
#!/bin/sh
set -eu
runtime=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "/lib/ld-musl-$(uname -m).so.1" --library-path "$runtime/lib" "$runtime/node.bin" "$@"
SCRIPT
chmod 755 "$stage/runtime" "$stage/runtime/node" "$stage/runtime/lib"
"$stage/runtime/node" --version
mv "$stage/runtime" "$root/runtime"
