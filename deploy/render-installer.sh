#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Render from the packaged bytes. A release requires every asset; a preview names the ones it serves.
set -eu
directory=${1:?expected artifact directory}
version=${2:?expected release version}
shift 2
case "$version" in *[!a-zA-Z0-9.+-]*) echo 'Invalid release version' >&2; exit 1;; esac
if [ "$#" = 0 ]; then
  set -- hermitbox hermitbox-linux-arm64 hermitbox-bootstrap-linux-x64.tar.gz hermitbox-bootstrap-linux-arm64.tar.gz
fi

cli_x64=''
cli_arm64=''
bootstrap_x64=''
bootstrap_arm64=''
for asset do
  case "$asset" in
    hermitbox|hermitbox-linux-arm64|hermitbox-bootstrap-linux-x64.tar.gz|hermitbox-bootstrap-linux-arm64.tar.gz) ;;
    *) echo "Unknown installer asset: $asset" >&2; exit 1;;
  esac
  digest=$(sha256sum < "$directory/$asset")
  digest=${digest%% *}
  case "$asset" in
    hermitbox) cli_x64=$digest ;;
    hermitbox-linux-arm64) cli_arm64=$digest ;;
    hermitbox-bootstrap-linux-x64.tar.gz) bootstrap_x64=$digest ;;
    hermitbox-bootstrap-linux-arm64.tar.gz) bootstrap_arm64=$digest ;;
  esac
done

output=$(mktemp "$directory/.install.sh.XXXXXXXX")
trap 'rm -f "$output"' EXIT
sed -e "s/__HERMITBOX_VERSION__/$version/g" \
    -e "s/__HERMITBOX_CLI_X64_SHA256__/$cli_x64/g" \
    -e "s/__HERMITBOX_CLI_ARM64_SHA256__/$cli_arm64/g" \
    -e "s/__HERMITBOX_BOOTSTRAP_X64_SHA256__/$bootstrap_x64/g" \
    -e "s/__HERMITBOX_BOOTSTRAP_ARM64_SHA256__/$bootstrap_arm64/g" \
    "$(dirname "$0")/install.sh" > "$output"
chmod 755 "$output"
mv -f "$output" "$directory/install.sh"
