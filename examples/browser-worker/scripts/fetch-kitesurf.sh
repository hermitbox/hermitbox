#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Fetches Kitesurf 2026.12.3's Worker build into vendor/, unmodified: the engine (dist/) and the
# fonts and scene host it reads through FONT_ASSETS, from the upstream image's linux/amd64
# manifest pinned by digest (Docker checks it), with upstream's LICENSE and NOTICE checked by
# SHA-256. The same pin as templates/browser/kitesurf.Dockerfile. Leaves out the image's workerd
# and its DevTools frontend, which this Worker never serves.
set -eu
cd "$(dirname "$0")/.."
image=ghcr.io/cloudflare/kitesurf@sha256:c864071c8b3defb76599a0c4018450aaf23e60a334453ccd941d081e52350636
commit=df8f5bbd21fde8f606eff4b034f6f13632a5f678
docker pull -q "$image" > /dev/null
rm -rf vendor
mkdir -p vendor/public
container=$(docker create "$image")
trap 'docker rm "$container" > /dev/null' EXIT
docker cp -q "$container:/opt/kitesurf/dist" vendor/kitesurf
for part in fonts rbi _headers; do
  docker cp -q "$container:/opt/kitesurf/public/$part" "vendor/public/$part"
done
chmod -R u+w vendor
for file in LICENSE:cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30 \
  NOTICE:e406ac51ccb9388b7db50e46371bfd0d85658d2e26c4fac4044bca7d1bbb947a; do
  name=${file%%:*} digest=${file#*:}
  curl -fsSL --retry 3 -o "vendor/$name" \
    "https://raw.githubusercontent.com/cloudflare/kitesurf/$commit/$name"
  printf '%s  %s\n' "$digest" "vendor/$name" | sha256sum -c - > /dev/null
done
echo "Kitesurf 2026.12.3 (commit $commit) is in vendor/"
