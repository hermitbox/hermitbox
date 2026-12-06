#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Test preparation runs as root; every installer and sandbox command runs as uid 1001.
set -eu
rewrite_ubuntu_sources() {
  hermitbox_source_root=$1
  hermitbox_source_mirror=$2
  hermitbox_sources_found=0
  for hermitbox_source in "$hermitbox_source_root/etc/apt/sources.list" \
    "$hermitbox_source_root"/etc/apt/sources.list.d/*.list \
    "$hermitbox_source_root"/etc/apt/sources.list.d/*.sources; do
    [ -f "$hermitbox_source" ] || continue
    case "$hermitbox_source" in
      *.sources)
        if grep -q '^URIs:' "$hermitbox_source"; then
          sed -i "s|^URIs:.*|URIs: $hermitbox_source_mirror|" "$hermitbox_source" || return 1
          hermitbox_sources_found=1
        fi ;;
      *)
        if grep -Eq '^deb(-src)?[[:space:]]' "$hermitbox_source"; then
          sed -Ei "s|^(deb(-src)?[[:space:]]+(\[[^]]*\][[:space:]]+)?)[^[:space:]]+|\1$hermitbox_source_mirror|" "$hermitbox_source" || return 1
          hermitbox_sources_found=1
        fi ;;
    esac
  done
  if [ "$hermitbox_sources_found" != 1 ]; then
    echo 'The Ubuntu fixture has no recognized signed archive sources' >&2
    return 1
  fi
}
# The minimal Ubuntu image uses the read-only runner roots until ca-certificates is installed.
fixture_apt() {
  set -- apt-get "$@" -o Acquire::ForceIPv4=true -o Acquire::Retries=3 \
    -o "Acquire::https::CaInfo=${HERMITBOX_TEST_APT_CA:-/etc/ssl/certs/ca-certificates.crt}"
  if [ "${HERMITBOX_PREPARE_ONLY:-0}" = 1 ]; then set -- timeout --kill-after=5s 45s "$@"; fi
  DEBIAN_FRONTEND=noninteractive "$@"
}
install_apt_prerequisites() {
  fixture_apt update -qq -o APT::Update::Error-Mode=any || return 1
  fixture_apt install -y -qq --no-install-recommends curl ca-certificates python3 passwd tar || return 1
  if [ "${HERMITBOX_PREPARE_ONLY:-0}" = 1 ]; then
    fixture_apt install -y dbus-user-session libpam-systemd polkitd
  fi
}
# A Fedora mirror can answer at a trickle. dnf's defaults wait out each file, so a slow mirror is
# dropped after 15 s under 64 KiB/s and librepo takes the next one from the metalink; a whole
# install that still fails is tried again, up to three times.
fixture_dnf() {
  for hermitbox_dnf_try in 1 2 3; do
    if timeout --kill-after=5s 75s dnf install -y --setopt=timeout=15 --setopt=minrate=64k \
      --setopt=retries=5 "$@"; then return 0; fi
    echo "dnf install $* failed (try $hermitbox_dnf_try of 3)" >&2
  done
  return 1
}
install_ubuntu_prerequisites() {
  for hermitbox_ubuntu_mirror in ${HERMITBOX_TEST_UBUNTU_MIRRORS:?The Ubuntu fixture needs its archive mirrors}; do
    rewrite_ubuntu_sources "$1" "$hermitbox_ubuntu_mirror" || return 1
    if install_apt_prerequisites; then return 0; fi
  done
  echo 'No Ubuntu mirror installed the test prerequisites' >&2
  return 1
}
if command -v apt-get >/dev/null; then
  if sh -c '. /etc/os-release; [ "$ID" = ubuntu ]'; then
    install_ubuntu_prerequisites ""
  else
    install_apt_prerequisites
  fi
elif command -v apk >/dev/null; then
  apk add --no-cache curl ca-certificates python3 shadow tar
elif command -v dnf >/dev/null; then
  fixture_dnf python3 shadow-utils util-linux tar gzip
  command -v curl >/dev/null || fixture_dnf curl-minimal
  if [ "${HERMITBOX_PREPARE_ONLY:-0}" = 1 ]; then
    fixture_dnf systemd-pam dbus-broker polkit
  fi
else
  echo 'Test preparation needs a supported distribution package manager' >&2; exit 1
fi
useradd -m -u 1001 -s /bin/sh hermitboxtest
if [ "${HERMITBOX_PREPARE_ONLY:-0}" = 1 ]; then exit 0; fi
python3 -m http.server 9876 --bind 127.0.0.1 --directory /artifacts > /tmp/artifact-server.log 2>&1 &
server=$!
trap 'kill "$server"' EXIT HUP INT TERM
curl --retry 5 --retry-connrefused --retry-delay 1 --max-time 10 -fsS http://127.0.0.1:9876/install.sh -o /dev/null
if [ "${HERMITBOX_TEST_ROOT_MODE:-0}" = 1 ]; then
  sh /local-acceptance.sh
elif [ "${HERMITBOX_UNSUPPORTED:-0}" = 1 ]; then
  su -s /bin/sh hermitboxtest -c 'python3 /unsupported-acceptance.py'
else
  su -s /bin/sh hermitboxtest -c 'sh /local-acceptance.sh'
fi
