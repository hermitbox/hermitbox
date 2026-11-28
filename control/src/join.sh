#!/bin/sh

# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
#
# SPDX-License-Identifier: AGPL-3.0-only

# Makes this host a node of a Blockly fleet (docs/fleet-operations.md, "Adding a node"). The node
# endpoint serves this script at /fleet/v1/join.sh, with daemon.json written into it. The line
# `bun scripts/fleet.ts token` prints fetches it only once the fleet CA matches the token's hash,
# and runs it as root:
#
#   sh join.sh <private file holding the bk1. token> <the fleet CA it checked> [hermitboxd join's options, such as --address <ip>]
#
# The token arrives in a file only root can read and reaches hermitboxd join on standard input, so it
# never shows in a process's arguments, which every account on the host can read.
#
# It installs Docker from Docker's own apt repository if it is missing, and nftables, which
# hermitboxd's unit needs before every start to keep sandboxs off the host and off each other's ports
# (`hermitboxd isolate`), gives Docker hermitboxd's
# daemon.json if it has none, installs the hermitboxd the control plane serves once its sha256
# matches (at /var/lib/hermitboxd/bin/hermitboxd, linked from /usr/local/bin), and runs `hermitboxd join`,
# which writes the configuration and starts the service. On a host that is already the node a
# `--node` token names, `hermitboxd join` enrolls it again (docs/fleet-operations.md §8).
set -eu

token_file=${1:?usage: join.sh <token file> <fleet CA file> [--address <ip>]}
ca=${2:?usage: join.sh <token file> <fleet CA file> [--address <ip>]}
shift 2
say() { printf 'join: %s\n' "$*"; }
fail() {
  printf 'join: %s\n' "$*" >&2
  exit 1
}

@ROOT_CHECK@

IFS= read -r token <"$token_file" || [ -n "$token" ] || fail "the token file is empty: paste the whole line again"

# The endpoint the token names: its payload is base64url JSON, with the URL as "u".
payload=$(printf '%s' "${token#bk1.}" | tr '_-' '/+')
case $((${#payload} % 4)) in
2) payload="$payload==" ;;
3) payload="$payload=" ;;
esac
url=$(printf '%s' "$payload" | base64 -d 2>/dev/null | sed -n 's/.*"u":"\([^"]*\)".*/\1/p')
[ -n "$url" ] || fail "the token names no control plane: paste the whole line fleet.ts token printed"

@PREPARE@

if ! command -v docker >/dev/null 2>&1; then
  command -v apt-get >/dev/null 2>&1 || fail "Docker is missing, and only Debian and Ubuntu are set up here: install Docker Engine, then paste the line again"
  . /etc/os-release
  codename=${VERSION_CODENAME:-}
  [ -n "$codename" ] || fail "can't tell this ${ID:-system}'s release: install Docker Engine, then paste the line again"
  say "installing Docker from Docker's apt repository"
  apt-get update -q
  apt-get install -yq ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $codename stable" \
    >/etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get install -yq docker-ce docker-ce-cli containerd.io
fi

if ! command -v nft >/dev/null 2>&1; then
  command -v apt-get >/dev/null 2>&1 || fail "nft is missing, and only Debian and Ubuntu are set up here: install nftables, then paste the line again"
  say "installing nftables"
  apt-get update -q
  apt-get install -yq nftables
fi

if [ ! -e /etc/docker/daemon.json ]; then
  say "giving Docker hermitboxd's daemon.json"
  mkdir -p /etc/docker
  cat >/etc/docker/daemon.json <<'DAEMON_JSON'
@DAEMON_JSON@
DAEMON_JSON
  # A restart would stop whatever already runs here; a reload applies live-restore and stops nothing.
  if [ -z "$(docker ps -q 2>/dev/null)" ]; then
    systemctl restart docker
  else
    systemctl reload docker
    say "Docker has running containers, so it was reloaded, not restarted: live-restore is on now, and the rest of daemon.json applies at Docker's next restart"
  fi
fi

@DAEMON_FETCH@
# Under the state directory, which is all the service may write, so hermitboxd can upgrade itself.
install -d -m 0700 /var/lib/hermitboxd
install -D -m 0755 "$dir/hermitboxd" /var/lib/hermitboxd/bin/hermitboxd
ln -sfn /var/lib/hermitboxd/bin/hermitboxd /usr/local/bin/hermitboxd
say "installed $(/usr/local/bin/hermitboxd --version)"
@AGENT_INSTALL@
/usr/local/bin/hermitboxd join "$@" <"$token_file"
