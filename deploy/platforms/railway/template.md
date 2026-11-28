<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../../../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Railway template fields

<p>
  <a href="../../../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

No account or template has been published. In Template Composer add one image service:

| Field | Value |
| --- | --- |
| Name | hermitbox |
| Image | ghcr.io/hermitbox/hermitbox:0.2.0 |
| Replicas | 1 |
| Volume mount | /var/lib/hermitbox |
| Public networking | Generate domain, target port 8080 |
| Health check | /healthz |
| PORT | 8080 |
| HERMITBOX_HOSTING_PLATFORM | railway |
| HERMITBOX_BOOTSTRAP_API_KEY | ${{secret(64)}} |
| HERMITBOX_PUBLIC_URL | https://${{RAILWAY_PUBLIC_DOMAIN}} |

Give the service enough memory for embedded Postgres, store and sandboxes (start with 2 GiB).
The generated key stays in service Variables. Keep the volume across redeploys.
Once a maintainer publishes the template, its returned deploy URL is the button target;
no invented template ID is usable. See [hosting](../../../docs/hosting.md#railway).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../../.github/assets/divider-dark.png">
    <img alt="" src="../../../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../../../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../../../LICENSE.md).
