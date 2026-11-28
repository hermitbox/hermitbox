#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Verify a release bootstrap, preflight without persistent changes, then install and start.
# The ordinary-user path never invokes sudo or writes outside HOME.
set -eu
# The release's name for this machine: x86_64's files keep their plain names, others carry it.
case "$(uname -s)/$(uname -m)" in
  Linux/x86_64)
    arch=x64 cli=hermitbox
    cli_digest='__HERMITBOX_CLI_X64_SHA256__' bootstrap_digest='__HERMITBOX_BOOTSTRAP_X64_SHA256__' ;;
  Linux/aarch64|Linux/arm64)
    arch=arm64 cli=hermitbox-linux-arm64
    cli_digest='__HERMITBOX_CLI_ARM64_SHA256__' bootstrap_digest='__HERMITBOX_BOOTSTRAP_ARM64_SHA256__' ;;
  *) echo 'hermitbox supports Linux on x86_64 and aarch64; this platform is not supported' >&2; exit 1 ;;
esac
for tool in curl sha256sum tar; do
  command -v "$tool" >/dev/null || { echo "hermitbox installation needs $tool" >&2; exit 1; }
done
# A system service such as cloud-init runs this without HOME; the account's own entry names it.
if [ -z "${HOME:-}" ]; then
  HOME=$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6) || HOME=
  if [ -z "$HOME" ]; then echo 'hermitbox installation needs HOME, and this account has no home directory' >&2; exit 1; fi
  export HOME
fi
umask 077
base=${HERMITBOX_RELEASE_BASE_URL:-https://github.com/hermitbox/hermitbox/releases/download/v__HERMITBOX_VERSION__}
case "$base" in
  http://127.0.0.1:*)
    authority=${base#http://127.0.0.1:}
    port=${authority%%/*}
    case "$port" in ''|*[!0-9]*) echo 'Loopback HTTP release URL needs a numeric port' >&2; exit 1;; esac
    ;;
  https://*) ;;
  *) echo 'The release URL must use HTTPS (or loopback HTTP for build artifacts)' >&2; exit 1 ;;
esac
temporary=$(mktemp -d "$HOME/.hermitbox-bootstrap.XXXXXX")
trap 'rm -rf "$temporary"' EXIT HUP INT TERM
download() {
  case "$base" in
    https://*) curl --proto '=https' --proto-redir '=https' --retry 5 --retry-all-errors --connect-timeout 15 --max-time 300 -fsSL "$base/$1" -o "$temporary/$1" ;;
    http://127.0.0.1:*) curl --proto '=http' --connect-timeout 15 --max-time 300 -fsS "$base/$1" -o "$temporary/$1" ;;
  esac
}
download_verified() {
  digest=$2
  case "$digest" in
    ''|*[!0123456789abcdef]*) echo "Missing release checksum for $1" >&2; exit 1 ;;
  esac
  if [ "${#digest}" -ne 64 ]; then echo "Invalid release checksum for $1" >&2; exit 1; fi
  download "$1"
  if ! (cd "$temporary" && printf '%s  %s\n' "$digest" "$1" | sha256sum -c - >/dev/null); then
    echo "Release checksum mismatch for $1" >&2; exit 1
  fi
}
preset=${HERMITBOX_PRESET:-}
if [ -z "$preset" ]; then
  if [ "$(id -u)" != 0 ]; then preset=user
  elif [ -f /.dockerenv ] || [ -f /run/.containerenv ] || [ -f /run/systemd/container ] || [ -n "${container:-}" ]; then preset=container
  elif [ -d /run/systemd/system ]; then preset=server
  else echo 'Root requires systemd or a container; run the command as an ordinary user' >&2; exit 1
  fi
fi
set -- --preset "$preset"
if [ "$preset" = server ] && [ -n "${HERMITBOX_DOMAIN:-}" ]; then
  set -- "$@" --domain "$HERMITBOX_DOMAIN"
fi
if [ "$preset" = server ]; then
  download_verified "$cli" "$cli_digest"
  chmod 700 "$temporary/$cli"
  if [ "${HERMITBOX_NO_UP:-0}" != 1 ]; then "$temporary/$cli" up "$@" --preflight; fi
  install -m 0755 "$temporary/$cli" /usr/local/bin/hermitbox
  destination=/usr/local/bin/hermitbox
else
  asset=hermitbox-bootstrap-linux-$arch.tar.gz
  download_verified "$asset" "$bootstrap_digest"
  mkdir "$temporary/unpacked"
  # The installer pins this archive. Its CLI authenticates the complete host bundle before activation.
  tar -xzf "$temporary/$asset" -C "$temporary/unpacked"
  if [ "${HERMITBOX_NO_UP:-0}" != 1 ]; then "$temporary/unpacked/bin/hermitbox" up "$@" --preflight; fi
  if [ "$(id -u)" = 0 ]; then bootstrap=/opt/hermitbox/cli; destination=/usr/local/bin/hermitbox
  else bootstrap="$HOME/.local/share/hermitbox-cli"; destination="$HOME/.local/bin/hermitbox"
  fi
  "$temporary/unpacked/bin/hermitbox" bootstrap-install "$temporary/unpacked" "$bootstrap" "$destination"
fi
"$destination" --version
if [ "${HERMITBOX_NO_UP:-0}" != 1 ]; then
  # sh -s may be consuming the script from stdin; services never inherit that pipe.
  "$destination" up "$@" </dev/null
fi
