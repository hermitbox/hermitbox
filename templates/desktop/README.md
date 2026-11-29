<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Desktop image

<p>
  <a href="../../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

A desktop image for the Hermitbox computer-use tools: Xvfb, JWM, x11vnc and noVNC, reached through
loopback listeners and expiring preview tokens.

## Contents

[Dockerfile](Dockerfile) inherits the versioned native-tools image; its layer and package licences
are listed in [the native-tools README](../native-tools/README.md). Its only added configuration
selects the Hermitbox desktop launcher (AGPL-3.0-only). Xvfb, JWM, x11vnc and noVNC remain
external programs with their installed notices.

The launcher runs as the sandbox user, binds VNC and websockify to loopback, and uses expiring
per-session preview tokens. See [native-tools.md](../../docs/guides/browser-and-desktop.md) for the SDK and
deployment configuration.

## Licences

The native layer also installs [requirements.txt](requirements.txt) with hashes. websockify 0.13.0
and jwcrypto are external LGPL-3.0 packages. The resolved NumPy, cryptography and other wheels
retain their respective BSD, Apache-2.0, MIT and Python notices.

[The Python review summary](../../docs/licences/desktop-python.json) records the scope; full
versions and hashes are in requirements.txt. Legal text remains in the installed wheels under
`/usr/local/lib/python3.12/site-packages`.

Corresponding upstream sources are linked from the build inputs and the wheels' metadata. This
repository copies no LGPL implementation.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/divider-dark.png">
    <img alt="" src="../../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../../LICENSE.md).
