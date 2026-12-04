#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Starts or restarts CI's local Postgres 17 container without GitHub services' single-mirror pull.
set -eu

image=postgres:17-alpine
name=hermitbox-postgres
user=hermitbox
password=hermitbox-test
db=hermitbox

if [ "${1:-}" = --restart ]; then
  docker start "$name" > /dev/null
else
  docker image inspect "$image" > /dev/null 2>&1 || sh "$(dirname "$0")/pull-library-image.sh" "$image"
  docker rm -f "$name" > /dev/null 2>&1 || true
  docker run -d --name "$name" -p 127.0.0.1:5432:5432 \
    -e "POSTGRES_USER=$user" -e "POSTGRES_PASSWORD=$password" -e "POSTGRES_DB=$db" \
    "$image" > /dev/null
fi

for attempt in $(seq 1 30); do
  docker exec "$name" pg_isready -U "$user" > /dev/null 2>&1 && exit 0
  [ "$attempt" = 30 ] && { docker logs "$name" >&2 || true; exit 1; }
  sleep 1
done
