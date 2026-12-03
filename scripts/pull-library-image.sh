#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Pulls a Docker official image (NAME:TAG, such as alpine:3.22) for a CI step and leaves it under
# NAME:TAG alone, whichever registry gave it, so later steps name and remove it by that name. Each
# attempt tries Google's mirror of Docker Hub, then Docker Hub itself, so a rate limit on one (the
# mirror's per-minute quota) is not a failed run; waits grow between attempts.
set -eu

image=${1:?expected an official image as NAME:TAG}
case "$image" in
  */* | *@*) echo "Expected an official image as NAME:TAG: $image" >&2; exit 1 ;;
esac
for wait in 2 5 10 20 40 0; do
  for source in "mirror.gcr.io/library/$image" "docker.io/library/$image"; do
    if docker pull -q "$source"; then
      docker tag "$source" "$image"
      docker image rm "$source" > /dev/null
      exit 0
    fi
  done
  [ "$wait" = 0 ] && exit 1
  sleep "$wait"
done
