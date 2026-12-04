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
# A registry that times out or drops the connection is asked again, up to three times in all, with
# a growing wait. A rate limit moves on to the next source at once: asking again won't lift it.
delay=${HERMITBOX_PULL_RETRY_DELAY:-5}
pull() {
  local source=$1 attempt err
  for attempt in 1 2 3; do
    if err=$(docker pull -q "$source" 2>&1 >&2); then
      return 0
    fi
    printf '%s\n' "$err" >&2
    case $err in *toomanyrequests*|*"429 Too Many Requests"*) return 1 ;; esac
    [ "$attempt" = 3 ] || sleep $((delay * attempt))
  done
  return 1
}
for source in "${sources[@]}"; do
  if docker image inspect "$source" >/dev/null 2>&1 || pull "$source"; then
    printf '%s\n' "$source"
    exit 0
  fi
done
exit 1
