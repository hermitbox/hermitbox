<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../../../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Koyeb service fields

<p>
  <a href="../../../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

Prepare one web service in the Koyeb dashboard with these fields:

| Field | Value |
| --- | --- |
| Image | `ghcr.io/hermitbox/hermitbox:0.2.10` |
| Port | `8080` |
| HTTP route | `/` |
| HTTP health check | `/healthz` |
| Instances | 1 |
| Memory | At least 2 GiB |
| Volume | Persistent, at `/var/lib/hermitbox`, in the same region, attached before the first start |
| Privileged mode | Off |
| `PORT` | `8080` |
| `HERMITBOX_HOSTING_PLATFORM` | `koyeb` |

No template secret generator is documented, so omit `HERMITBOX_BOOTSTRAP_API_KEY` and read the
once-only `apiKey` in the first successful service log. `KOYEB_PUBLIC_DOMAIN` supplies the origin.

Koyeb's deploy button cannot attach a persistent volume, so create this service and its volume in
the Koyeb dashboard. See [hosting](../../../docs/hosting/index.md#koyeb) for the storage and kernel
boundaries.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../../.github/assets/divider-dark.png">
    <img alt="" src="../../../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../../../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../../../LICENSE.md).
