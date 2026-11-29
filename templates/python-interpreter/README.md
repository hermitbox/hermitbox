<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Python interpreter image

<p>
  <a href="../../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

An image with CPython 3.12.14 and its scientific libraries for the Hermitbox code interpreter. The
node supplies the agent; this image supplies the native kernel and libraries.

```sh
# Build the image.
docker build -t alpine:hermitbox-python-interpreter templates/python-interpreter

# Register it as a template and warm it.
hermitbox template create python-interpreter --image alpine:hermitbox-python-interpreter
```

Released image: `ghcr.io/hermitbox/hermitbox-python-interpreter:<version>`.

## Contents

The digest-pinned official CPython 3.12.14 slim bookworm image preserves CPython's PSF and
historical licence text and Debian package copyright files under `/usr/share/doc`.
`requirements.txt` installs hash-pinned wheels without modifying their source, retaining each
`*.dist-info` licence/NOTICE. The final layer contains Hermitbox's AGPL-3.0-only IPython
configuration.

Agg and the inline backend produce PNG/SVG; pandas tables also have JSON rows. The sandbox's home
is `/data`, its data, as on the process tier: matplotlib's configuration and font cache are
writable there, built once by the template and kept by every sandbox made from it.

An optional build secret `proxy_ca` can supply a network environment's CA bundle. It is used
only during wheel download and is not installed in the output image. TLS verification stays on.

## Licences

[The interpreter reference](../../docs/guides/code-interpreter.md) lists direct versions/licences.
[Python wheel review](../../docs/licences/python-interpreter.json) and
[base-package review](../../docs/licences/interpreter-base.json) are summarized; full inventories
and notices remain in the image packages. NumPy/SciPy bundled BLAS/runtime notices remain in their
wheel licence files.

Certifi 2026.10.23 is an unmodified MPL-2.0 dependency; its corresponding source and notices are
freely available from [PyPI](https://pypi.org/project/certifi/2026.10.23/#files) and the
[upstream source](https://github.com/certifi/python-certifi). Hermitbox copies no copyleft source.

The Rust agent's option-ext 0.2.0 dependency is MPL-2.0; its unmodified source is available at
[crates.io](https://crates.io/crates/option-ext/0.2.0) under the
[MPL-2.0 terms](https://www.mozilla.org/en-US/MPL/2.0/).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/divider-dark.png">
    <img alt="" src="../../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../../LICENSE.md).
