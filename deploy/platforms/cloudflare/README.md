<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../../../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Cloudflare

<p>
  <a href="../../../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

Deploy Hermitbox control, edge, and sandboxes to your Cloudflare account on Workers, Durable Objects, R2, and Containers:

```sh
hermitbox deploy cloudflare
```

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/hermitbox/hermitbox/tree/main/deploy/platforms/cloudflare)

`HERMITBOX_API_KEY` is required as a Worker secret when deploying with the button; `hermitbox deploy cloudflare` generates and uploads it automatically and saves client credentials locally. See [Hermitbox on Cloudflare](../../../docs/hosting/cloudflare.md) for tiers, guarantees, and limits.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../../.github/assets/divider-dark.png">
    <img alt="" src="../../../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../../../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../../../LICENSE.md).
