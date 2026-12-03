#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Tests pull-library-image.sh with a stand-in docker that refuses the registries a case names, and
# that no workflow pulls an image once with nothing to catch a refusal.
set -eu

root="$(cd "$(dirname "$0")/.." && pwd)"
script="$root/scripts/pull-library-image.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cat > "$work/docker" <<'STUB'
#!/bin/sh
echo "docker $*" >> "$PULL_LOG"
for refused in $PULL_REFUSED; do
  case "$1 $3" in "pull $refused"*) exit 1 ;; esac
done
STUB
cat > "$work/sleep" <<'STUB'
#!/bin/sh
echo "sleep $*" >> "$PULL_LOG"
STUB
chmod +x "$work/docker" "$work/sleep"

pull() {
  : > "$work/log"
  PULL_LOG="$work/log" PULL_REFUSED="$1" PATH="$work:$PATH" sh "$script" alpine:3.22
}
expect() {
  if [ "$(cat "$work/log")" != "$1" ]; then
    printf 'Expected:\n%s\nGot:\n%s\n' "$1" "$(cat "$work/log")" >&2
    exit 1
  fi
}

pull ''
expect 'docker pull -q mirror.gcr.io/library/alpine:3.22
docker tag mirror.gcr.io/library/alpine:3.22 alpine:3.22
docker image rm mirror.gcr.io/library/alpine:3.22'

pull 'mirror.gcr.io/'
expect 'docker pull -q mirror.gcr.io/library/alpine:3.22
docker pull -q docker.io/library/alpine:3.22
docker tag docker.io/library/alpine:3.22 alpine:3.22
docker image rm docker.io/library/alpine:3.22'

if pull 'mirror.gcr.io/ docker.io/'; then
  echo 'Both registries refused, yet the pull passed' >&2
  exit 1
fi
if [ "$(grep -c '^docker pull' "$work/log")" != 12 ] || [ "$(grep -c '^sleep' "$work/log")" != 5 ] ||
  grep -qE '^docker (tag|image)' "$work/log"; then
  cat "$work/log" >&2
  exit 1
fi

# A pull a registry can refuse is retried: inside an if, or a retry loop's "&& break".
once=$(grep -n 'docker pull' "$root"/.github/workflows/*.yml |
  grep -vE 'if docker pull|docker pull[^#]*&& break' || true)
if [ -n "$once" ]; then
  printf 'Pull these with scripts/pull-library-image.sh or a retry loop:\n%s\n' "$once" >&2
  exit 1
fi
echo 'pull-library-image.sh: the mirror, then Docker Hub, with waits; every workflow pull retried'
