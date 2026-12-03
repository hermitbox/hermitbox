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
  # Docker Hub's copy is pulled as NAME:TAG itself: Docker names docker.io/library/NAME:TAG so,
  # and a tag of it and a removal of the source would remove the image.
  if docker pull -q "mirror.gcr.io/library/$image"; then
    docker tag "mirror.gcr.io/library/$image" "$image"
    docker image rm "mirror.gcr.io/library/$image" > /dev/null
    exit 0
  fi
  docker pull -q "$image" && exit 0
  [ "$wait" = 0 ] && exit 1
  sleep "$wait"
done
