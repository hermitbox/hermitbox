---
title: Nightly channel
description: Opt in to daily builds of Hermitbox from `main` ahead of stable releases, and switch back to stable at any time.
agent: >-
  Install or upgrade Hermitbox on the nightly channel only when I explicitly ask for unreleased
  fixes from `main`. Use `curl -fsSL https://hbx.sh/nightly | sh` for a fresh host install or
  `hermitbox upgrade --channel nightly` for an existing local install, and switch back to stable
  with `hermitbox upgrade --channel stable` or `curl -fsSL https://hbx.sh | sh`.
---

# Nightly channel

Hermitbox publishes a daily nightly pre-release when a new commit on `main` passes the full Nightly matrix. Nightly builds give you unreleased fixes and features early while keeping every default channel (`latest`, `https://hbx.sh`, and Hermitbox Desktop stable updates) on the latest stable release.

- Nightly versions use `<next_patch>-nightly.<YYYYMMDD>.<run>` (for example `0.3.5-nightly.20261208.1`), which always sort strictly below the next production release (`<next_patch>`).
- Python packages use PEP 440 developmental versions (`<next_patch>.dev<YYYYMMDD><run>`, the run as six digits, for example `0.3.5.dev20261208000001`), which also sort below `<next_patch>`.
- Nightly documentation built from `main` is published at `https://docs.hermitbox.dev/nightly/`. Stable documentation remains at `https://docs.hermitbox.dev/latest/`.

## Install nightly

### Host installer and CLI (Linux)

Run the nightly installer for a fresh host:

```sh
curl -fsSL https://hbx.sh/nightly | sh
```

Or switch an existing `user` or `container` installation to nightly, keeping your data and credentials:

```sh
hermitbox upgrade --channel nightly
```

`hermitbox upgrade` takes `--channel` from 0.3.5. An installation on 0.3.4 or earlier switches by
running the nightly installer above, which keeps its data and credentials too.

Once on the nightly channel, plain `hermitbox upgrade` stays on nightly and picks up each newer nightly or newer stable release that supersedes it.

### TypeScript and CLI on npm

```sh
npm install hermitbox@nightly
npx @hermitbox/cli@nightly --help
```

### Python SDK on PyPI

```sh
pip install --pre --upgrade hermitbox
```

With `uv`:

```sh
uv pip install --prerelease=allow hermitbox
```

### Container images on GHCR

```sh
docker pull ghcr.io/hermitbox/hermitbox:nightly
docker pull ghcr.io/hermitbox/hermitboxd:nightly
```

Template images published alongside each nightly carry the `:nightly` tag as well.

### Rust SDK

Crates published to crates.io can never be deleted, so nightlies are not published to crates.io. Depend on `main` over Git when testing unreleased Rust SDK changes:

```toml
[dependencies]
hermitbox = { git = "https://github.com/hermitbox/hermitbox", branch = "main" }
```

### Hermitbox Desktop

In Hermitbox Desktop, open **This machine**, find the **Hermitbox Desktop** card, and select **Try nightly**. Hermitbox Desktop defaults to the **stable** channel unless you opt in here (or install a nightly build directly).

## Switch back to stable

### Host installer and CLI

```sh
hermitbox upgrade --channel stable
```

Or reinstall from the stable bootstrap URL:

```sh
curl -fsSL https://hbx.sh | sh
```

### TypeScript, Python, containers, and Desktop

- **npm**: `npm install hermitbox@latest` (or `npx @hermitbox/cli@latest`)
- **Python**: `pip install --upgrade hermitbox` (or `uv pip install hermitbox` without `--prerelease=allow`)
- **Container images**: pull the `latest` release tag or your pinned stable version tag
- **Rust SDK**: replace the Git dependency with your pinned version from crates.io
- **Hermitbox Desktop**: in **This machine**, click **Switch to stable** and run an update check (or reinstall from the stable download feed)
