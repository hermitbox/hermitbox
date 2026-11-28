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

Prepare one web service from `ghcr.io/hermitbox/hermitbox:0.2.0`, port `8080`, HTTP route `/`,
HTTP health check `/healthz`, one instance, at least 2 GiB memory. Create and attach a
persistent volume at `/var/lib/hermitbox` in the same region before the first start.
Set `PORT=8080` and `HERMITBOX_HOSTING_PLATFORM=koyeb`. Keep privileged mode off.
No template secret generator is documented; omit HERMITBOX_BOOTSTRAP_API_KEY and read the
once-only apiKey in the first successful service log. KOYEB_PUBLIC_DOMAIN supplies the origin.

Koyeb's deploy button cannot attach the required volume. Do not publish a stateless button:
prepare this service with its volume in the dashboard. See
[hosting](../../../docs/hosting.md#koyeb) for the storage and kernel boundaries.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../../.github/assets/divider-dark.png">
    <img alt="" src="../../../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../../../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../../../LICENSE.md).
