<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Browser image

<p>
  <a href="../../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

A container image with Chromium's headless shell for the Hermitbox browser tool, reached through
loopback listeners and expiring preview tokens. See [native-tools.md](../../docs/guides/browser-and-desktop.md).

## Contents

The donor is the official Playwright 1.65.0 Ubuntu noble image, pinned to its amd64 digest in
[Dockerfile](Dockerfile).

The final image contains Chromium headless shell revision 1254, version 158.0.8127.18 (BSD and
retained third-party notices), and FFmpeg revision 1013 (LGPL-2.1 and retained notices). The
headless shell keeps Chromium's sandbox enabled.

It also carries Lightpanda 1.0.7 (AGPL-3.0), the upstream `lightpanda-x86_64-linux` release binary
checked by SHA-256, unmodified, with its licence and the directions to its corresponding source in
`/opt/hermitbox/lightpanda/` ([LIGHTPANDA-SOURCE.txt](LIGHTPANDA-SOURCE.txt)). It serves CDP when
a browser is opened with `engine: 'lightpanda'`, on a Unix socket in the private tool directory,
with telemetry off.

[kitesurf.Dockerfile](kitesurf.Dockerfile) builds the `browser-kitesurf` image: this one with
Kitesurf 2026.12.3 (Apache-2.0, with Stylo under MPL-2.0) added, its upstream image's workerd and
engine files copied unmodified from the amd64 manifest pinned by digest, with its LICENSE, NOTICE
and source directions in `/opt/hermitbox/kitesurf/` ([KITESURF-SOURCE.txt](KITESURF-SOURCE.txt)).
It is a separate image so that this one, which every Chromium sandbox pulls, doesn't carry
Kitesurf's 290 MB. Kitesurf serves CDP on loopback port 9224 when a browser is opened with
`engine: 'kitesurf'`. Upstream calls it experimental and warns that workerd is not
a hardened sandbox; the Hermitbox sandbox is what contains its pages.

Each engine starts on its first use.

The donor's full Chromium includes proprietary Widevine. The build removes that tree, Firefox and
WebKit before it copies the sanitized filesystem into a scratch final image, so no published layer
contains Widevine.

[package-lock.json](package-lock.json) pins playwright-core 1.65.0 (Apache-2.0), http-proxy 1.18.1
and its MIT dependencies, and ws 8.23.1 (MIT) for the Lightpanda and Kitesurf relay, which refuses
the CDP methods an engine can't serve. The launch and proxy wrappers are AGPL-3.0-only; browser and proxy
listeners bind to loopback and preview access requires an expiring token.

## Licences

The donor's seven audited layers and 515 package notices are summarized in
[the image review](../../docs/licences/playwright.json); Ubuntu packages retain their licences
under `/usr/share/doc`.

[The npm review summary](../../docs/licences/browser.json) records the scope; full package
licences and notices are installed under `/opt/hermitbox/browser/node_modules`.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/divider-dark.png">
    <img alt="" src="../../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../../LICENSE.md).
