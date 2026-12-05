#!/bin/sh
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
#
# SPDX-License-Identifier: AGPL-3.0-only

# Builds the documentation of every release from its own tagged commit, as docs.hermitbox.dev
# serves it, into OUT/v<version>/, one directory per release. The release workflow deploys them
# together, so each version's pages stay where they were and the newest is the default.
#
#   infra/docs/releases.sh OUT     run from a checkout with every v* tag fetched
#
# Not for a pull request's preview (preview.sh) or the current tree's build (site/tools/build.ts).
set -eu
# The first public release; the documentation of the 0.2 releases before it was never served
# beside a newer one, and v0.2.0's fails its own link check at its tag.
oldest=v0.3.0
out=${1:?OUT}
mkdir -p "$out"
out=$(cd "$out" && pwd)
work=$(mktemp -d)
trap 'git worktree prune; rm -rf "$work"' EXIT
for tag in $(git tag -l 'v[0-9]*.[0-9]*.[0-9]*' --sort=v:refname); do
  case $tag in *-*) continue ;; esac # pre-releases keep no documentation
  [ "$(printf '%s\n%s\n' "$oldest" "$tag" | sort -V | head -n 1)" = "$oldest" ] || continue
  tree="$work/$tag"
  git worktree add -q --detach "$tree" "$tag"
  echo "Building the documentation of $tag"
  (
    cd "$tree"
    bun install --frozen-lockfile --ignore-scripts > /dev/null
    (cd site && bun install --frozen-lockfile --ignore-scripts > /dev/null)
    HERMITBOX_SITE_URL=https://docs.hermitbox.dev/ bun site/tools/build.ts > "$work/$tag.log" 2>&1 || {
      tail -n 40 "$work/$tag.log" >&2
      echo "The documentation of $tag did not build" >&2
      exit 1
    }
  )
  test -d "$tree/site/dist/$tag" || { echo "$tag built no site/dist/$tag" >&2; exit 1; }
  rm -rf "${out:?}/$tag"
  mv "$tree/site/dist/$tag" "$out/$tag"
  git worktree remove --force "$tree"
done
ls "$out"
