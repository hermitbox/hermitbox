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

The donor is the official Playwright 1.65.0 Ubuntu noble image, pinned to its
amd64 digest in [Dockerfile](Dockerfile). Its seven audited layers and 515
package notices are summarized in [the image review](../../docs/licences/playwright.json);
Ubuntu packages retain their licences under `/usr/share/doc`.

The final image contains Chromium headless shell revision 1254, version
158.0.8127.18 (BSD and retained third-party notices), and FFmpeg revision 1013
(LGPL-2.1 and retained notices). The donor's full Chromium includes proprietary
Widevine: that tree, Firefox and WebKit are removed before the sanitized filesystem
is copied into a scratch final image. Thus no published layer contains Widevine.
The headless shell keeps Chromium's sandbox enabled.

[package-lock.json](package-lock.json) pins playwright-core 1.65.0 (Apache-2.0),
http-proxy 1.18.1 and its MIT dependencies. [The npm review summary](../../docs/licences/browser.json) records the scope; full package licences and notices are installed under `/opt/hermitbox/browser/node_modules`. The launch and proxy wrappers are
AGPL-3.0-only; browser and proxy listeners bind to loopback and preview access
requires an expiring token. See [native-tools.md](../../docs/native-tools.md).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/divider-dark.png">
    <img alt="" src="../../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../../LICENSE.md).
