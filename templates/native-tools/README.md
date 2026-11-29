<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Native tools image

<p>
  <a href="../../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

The shared base image for the Hermitbox native tools: SSH, FUSE and object-store mounts, and the
X11 desktop, as unmodified external programs. This image grants no host capability or isolation
exception by itself; see [native-tools.md](../../docs/guides/browser-and-desktop.md) for the explicit host policy.

## Base image

The immutable base is Python 3.12.14 on Debian bookworm, pinned by digest in
[Dockerfile](Dockerfile). Python uses the PSF licence; Debian retains each installed package's
notices under `/usr/share/doc`.

[The Debian package review summary](../../docs/licences/native-tools-debian.json) records the review
scope; package versions and hashes are pinned in [debian.lock.json](debian.lock.json), and licences
are installed in the image.

## Bundled programs

The next layer installs unmodified external programs: OpenSSH 9.2p1 (BSD/ISC/MIT), FUSE 3
(GPL/LGPL), Xvfb (X11/MIT), JWM (MIT), x11vnc (GPL-2.0), xdotool (BSD), and scrot (MIT). It
retains their full copyright files. This repository copies no copyleft implementation.

Rebuilds verify every archive against [debian.lock.json](debian.lock.json), including optional
build-cache entries.

`install.py` exposes verified archive retrieval without installing anything on import. Its
downloads follow the templates' one retry policy, `../archive_retry.py`, copied unchanged into the
image.

Transport errors, HTTP 429 and every 5xx are tried again with doubling waits within about three
minutes; other refusals and digest mismatches fail at once. Each package is read first from the
input mirror by its digest (`HERMITBOX_INPUT_MIRROR`, empty to turn it off), and a miss or other
bytes go to the pinned address at once.

`install_test.py` drives it against real loopback answers and temporary caches, without dpkg or
host changes.

The same layer adds Mountpoint S3 1.24.0 (Apache-2.0 with bundled third-party notices), rclone
1.76.0 (MIT with vendor notices), and noVNC 1.7.0 (MPL-2.0 with BSD/OFL and asset notices).
[artifacts.json](artifacts.json) pins their hashes and source URLs.

[inputs.py](inputs.py) reads them under the same retry policy and input mirror as the packages.
Every workflow that builds this image fills its build cache with it first, and `artifacts.py`
takes them from there:

```sh
python3 templates/native-tools/inputs.py templates/native-tools/cache
```

Full external-program notices are installed under `/opt/hermitbox/native-tools/notices`;
[rclone's module review summary](../../docs/licences/rclone-modules.json) records the review scope;
resolved versions remain in the pinned source.

The rclone test variant removes the Mountpoint launcher so acceptance exercises the real fallback
rather than a directory mirror.

The final additions are the hash-locked desktop Python dependencies described in
[the desktop README](../desktop/README.md) and Hermitbox's AGPL-3.0-only launch wrappers.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/divider-dark.png">
    <img alt="" src="../../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../../LICENSE.md).
