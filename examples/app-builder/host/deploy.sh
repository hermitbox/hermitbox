#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Puts the checkout this runs from on this server as the app builder, open to anyone: Bun, the
# example's packages, a system user, the service on loopback and a Cloudflare Tunnel to it. Run as
# root on a server where `curl -fsSL https://hbx.sh | HERMITBOX_DOMAIN=<domain> sh` has run, after
# writing /etc/app-builder/app-builder.env and /etc/app-builder/tunnel.json (README.md, "Open it
# to anyone"). Running it again updates it in place.
set -eu
src=$(cd "$(dirname "$0")/../../.." && pwd)
here=$src/examples/app-builder/host
etc=/etc/app-builder
# Bun as the repository's Dockerfile pins it; cloudflared from its GitHub release. Digests from the
# release pages, checked before either runs.
bun_version=1.4.5
bun_sha256=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
cloudflared_version=2026.11.2
cloudflared_sha256=56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf

for file in "$etc/app-builder.env" "$etc/tunnel.json"; do
  [ -f "$file" ] || { echo "Missing $file: README.md, Open it to anyone" >&2; exit 1; }
done
command -v git >/dev/null && command -v unzip >/dev/null ||
  { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git unzip; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [ "$(/usr/local/bin/bun --version 2>/dev/null)" != "$bun_version" ]; then
  curl -fsSL -o "$work/bun.zip" \
    "https://github.com/oven-sh/bun/releases/download/bun-v$bun_version/bun-linux-x64.zip"
  echo "$bun_sha256  $work/bun.zip" | sha256sum -c -
  unzip -q -o "$work/bun.zip" -d "$work"
  install -m 755 "$work/bun-linux-x64/bun" /usr/local/bin/bun
fi
if ! /usr/local/bin/cloudflared --version 2>/dev/null | grep -q " $cloudflared_version "; then
  curl -fsSL -o "$work/cloudflared" \
    "https://github.com/cloudflare/cloudflared/releases/download/$cloudflared_version/cloudflared-linux-amd64"
  echo "$cloudflared_sha256  $work/cloudflared" | sha256sum -c -
  install -m 755 "$work/cloudflared" /usr/local/bin/cloudflared
fi
id app-builder >/dev/null 2>&1 ||
  useradd --system --home-dir /var/lib/app-builder --shell /usr/sbin/nologin app-builder
# The services run as app-builder: they read their settings, and nothing else here can be written.
chown root:app-builder "$etc" "$etc/app-builder.env" "$etc/tunnel.json"
chmod 750 "$etc"
chmod 640 "$etc/app-builder.env" "$etc/tunnel.json"
(cd "$src" && /usr/local/bin/bun install --frozen-lockfile --filter hermitbox-example-app-builder)

# The tunnel carries the public address to the service on loopback; nothing else is served.
host=$(sed -n 's#^APP_BUILDER_PUBLIC_URL=https://\([^/]*\).*#\1#p' "$etc/app-builder.env")
port=$(sed -n 's/^APP_BUILDER_PORT=//p' "$etc/app-builder.env")
tunnel=$(sed -n 's/.*"TunnelID" *: *"\([^"]*\)".*/\1/p' "$etc/tunnel.json")
sed -e "s#__TUNNEL__#$tunnel#" -e "s#__HOST__#$host#" -e "s#__PORT__#${port:-3210}#" \
  "$here/cloudflared.yml" > "$etc/cloudflared.yml"
chown root:app-builder "$etc/cloudflared.yml"
chmod 640 "$etc/cloudflared.yml"
sed -e "s#__SRC__#$src#" "$here/app-builder.service" > /etc/systemd/system/app-builder.service
install -m 644 "$here/app-builder-tunnel.service" /etc/systemd/system/app-builder-tunnel.service
systemctl daemon-reload
systemctl enable app-builder.service app-builder-tunnel.service
systemctl restart app-builder.service app-builder-tunnel.service
systemctl --no-pager --lines=0 status app-builder.service app-builder-tunnel.service
