<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../../../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# DigitalOcean

<p>
  <a href="../../../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

Hermitbox does not ship a DigitalOcean App Platform spec because App Platform has no persistent
volumes. Managed Postgres and Spaces cannot retain this release's fleet identity or local sandbox
data, so a `deploy.template.yaml` or App Platform button would silently lose state on replacement.

Use the [cloud-init file](../cloud-init/user-data.yaml) on a rented machine instead. See
[hosting](../../../docs/hosting/index.md#digitalocean-app-platform) for the three storage paths checked.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../../.github/assets/divider-dark.png">
    <img alt="" src="../../../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../../../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../../../LICENSE.md).
