#!/bin/sh
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
#
# SPDX-License-Identifier: AGPL-3.0-only

# Uploads a pull request's build as a preview version of a Hermitbox Worker, records its commit for
# the preview router at *.priv.hbx.sh, and keeps one comment on the pull request with its addresses.
#
#   infra/docs/preview.sh TARGET DIRECTORY   TARGET is site, docs or dl; DIRECTORY holds wrangler.toml
#
# Reads CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, PR, SHA, GH_TOKEN and GITHUB_REPOSITORY. The
# version is uploaded, never deployed: production keeps answering with what main deployed.
set -eu
target=${1:?TARGET}
dir=${2:?DIRECTORY}
namespace=30a8c8ce09c44d00aa240c6e2154563f # KV hermitbox-previews, read by the router
wrangler() { (cd "$dir" && WRANGLER_SEND_METRICS=false bunx wrangler@4.169.0 "$@"); }

alias="pr-$PR"
short=$(printf '%s' "$SHA" | cut -c1-7)
out=$(wrangler versions upload --preview-alias "$alias" --message "$short" 2>&1) || {
  printf '%s\n' "$out"
  exit 1
}
printf '%s\n' "$out"
version=$(printf '%s\n' "$out" | sed -n 's/.*Version ID: *\([0-9a-f-]\{36\}\).*/\1/p' | head -n 1)
[ -n "$version" ] || { echo 'wrangler printed no version ID' >&2; exit 1; }
wrangler kv key put --remote --namespace-id "$namespace" "$target:$short" "$(printf '%s' "$version" | cut -c1-8)"

marker="<!-- hermitbox-preview:$target -->"
body="$marker
Preview of \`hermitbox-$target\` (kept out of search engines):

- https://$alias-$target.priv.hbx.sh: this pull request's newest commit
- https://$short-$target.priv.hbx.sh: commit $short"
comments="repos/$GITHUB_REPOSITORY/issues/$PR/comments"
id=$(gh api "$comments" --paginate --jq ".[] | select(.body | startswith(\"$marker\")) | .id" | head -n 1)
if [ -n "$id" ]; then
  gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/comments/$id" -f body="$body" > /dev/null
else
  gh api "$comments" -f body="$body" > /dev/null
fi
echo "Preview: https://$alias-$target.priv.hbx.sh and https://$short-$target.priv.hbx.sh"
