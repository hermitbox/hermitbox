#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Tests start-postgres.sh fallback pull, container run, restart mode, and workflow coverage.
set -eu

root="$(cd "$(dirname "$0")/.." && pwd)"
script="$root/scripts/start-postgres.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat > "$work/docker" <<'STUB'
#!/bin/sh
echo "docker $*" >> "$PG_LOG"
case "$1" in
  image)
    if [ "${PG_HAS_IMAGE:-0}" = 1 ]; then exit 0; fi
    exit 1
    ;;
  pull)
    for refused in ${PULL_REFUSED:-}; do
      case "$3" in "$refused"*) exit 1 ;; esac
    done
    ;;
esac
STUB
cat > "$work/sleep" <<'STUB'
#!/bin/sh
echo "sleep $*" >> "$PG_LOG"
STUB
chmod +x "$work/docker" "$work/sleep"

: > "$work/log"
PG_LOG="$work/log" PULL_REFUSED="mirror.gcr.io/" PATH="$work:$PATH" sh "$script"
expected='docker image inspect postgres:17-alpine
docker pull -q mirror.gcr.io/library/postgres:17-alpine
docker pull -q postgres:17-alpine
docker rm -f hermitbox-postgres
docker run -d --name hermitbox-postgres -p 127.0.0.1:5432:5432 -e POSTGRES_USER=hermitbox -e POSTGRES_PASSWORD=hermitbox-test -e POSTGRES_DB=hermitbox postgres:17-alpine
docker exec hermitbox-postgres pg_isready -U hermitbox'
if [ "$(cat "$work/log")" != "$expected" ]; then
  printf 'Expected:\n%s\nGot:\n%s\n' "$expected" "$(cat "$work/log")" >&2
  exit 1
fi

: > "$work/log"
PG_LOG="$work/log" PATH="$work:$PATH" sh "$script" --restart
expected_restart='docker start hermitbox-postgres
docker exec hermitbox-postgres pg_isready -U hermitbox'
if [ "$(cat "$work/log")" != "$expected_restart" ]; then
  printf 'Expected restart:\n%s\nGot:\n%s\n' "$expected_restart" "$(cat "$work/log")" >&2
  exit 1
fi

leftover=$(grep -n 'mirror.gcr.io/library/postgres' "$root"/.github/workflows/*.yml || true)
if [ -n "$leftover" ]; then
  printf 'Workflows still pull postgres directly from mirror.gcr.io:\n%s\n' "$leftover" >&2
  exit 1
fi
echo 'start-postgres.sh: mirror fallback to Docker Hub, restart mode, and zero workflow mirror pins'
