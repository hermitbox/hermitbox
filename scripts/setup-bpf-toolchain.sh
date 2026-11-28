#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Prepare the pinned compiler and headers on the Ubuntu runner before rebuilding the BPF objects.
set -euo pipefail

pins=(clang-18=1:18.1.3-1ubuntu1 llvm-18=1:18.1.3-1ubuntu1 libbpf-dev=1:1.3.0-2build2)

installed() {
  local pin status
  for pin in "${pins[@]}"; do
    status=$(dpkg-query -W -f='${db:Status-Eflag} ${db:Status-Status} ${Version}' "${pin%%=*}" 2>/dev/null) || return 1
    [[ $status == "ok installed ${pin#*=}" ]] || return 1
  done
}

if installed; then
  echo "BPF toolchain already installed: ${pins[*]}"
  exit 0
fi

# The hosted Ubuntu 24.04 image supplies this signed source list and its indexes. Ignore
# third-party repositories for these Ubuntu packages, including when a refresh is necessary.
apt_options=(-o Dir::Etc::sourcelist=sources.list.d/ubuntu.sources -o Dir::Etc::sourceparts=/dev/null
             -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30
             -o DPkg::Lock::Timeout=30)
fetch() {
  sudo timeout --kill-after=5s 3m apt-get "${apt_options[@]}" -y --no-install-recommends \
    --download-only install "${pins[@]}"
}

echo "Downloading pinned BPF packages using the runner's existing Ubuntu indexes"
if ! fetch; then
  echo "Refreshing signed Ubuntu indexes after the package download failed"
  sudo timeout --kill-after=5s 3m apt-get "${apt_options[@]}" -o APT::Update::Error-Mode=any update
  echo "Downloading pinned BPF packages using the refreshed Ubuntu indexes"
  fetch
fi
echo "Installing downloaded BPF packages: ${pins[*]}"
sudo apt-get "${apt_options[@]}" -y --no-install-recommends --no-download install "${pins[@]}"
installed || { echo "Installed BPF packages do not match the required pins: ${pins[*]}" >&2; exit 1; }
