#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Print a locally available, digest-pinned image reference for the host acceptance jobs.
set -euo pipefail

image=${1:?expected a pinned host image}
if [[ ! $image =~ @sha256:[0-9a-f]{64}$ ]]; then
  echo "Host acceptance images must be pinned by SHA-256: $image" >&2
  exit 1
fi

sources=("$image")
if [[ $image == mirror.gcr.io/library/* ]]; then
  sources+=("docker.io/${image#mirror.gcr.io/}")
fi
# A registry that times out once (registry.fedoraproject.org has) gets two more tries per source.
for source in "${sources[@]}"; do
  if docker image inspect "$source" >/dev/null 2>&1; then
    printf '%s\n' "$source"
    exit 0
  fi
  for delay in 10 30 0; do
    if docker pull -q "$source" >&2; then
      printf '%s\n' "$source"
      exit 0
    fi
    if [ "$delay" -gt 0 ]; then
      echo "Pulling $source failed; retrying in ${delay}s" >&2
      sleep "$delay"
    fi
  done
done
exit 1
