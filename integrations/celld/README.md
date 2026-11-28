<!-- SPDX-License-Identifier: Apache-2.0 -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Hermitbox bridge for celld

<p>
  <a href="../../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

Bridge a celld Worker to Hermitbox sandboxes over a private HTTP listener. Read
[PROPOSAL.md](PROPOSAL.md) for the missing upstream interface and supported surface.

`containerBridge(hb, {token,image,port,idle,spec})` returns a Hono app. Serve it on a private
loopback/VPN listener. Its bearer token belongs only in the celld server environment.

The Worker in prototype/ persists one sandbox id per DO, creates on first request, proxies HTTP,
and accepts /sleep and /delete for the example's lifecycle. Set `HERMITBOX_BRIDGE_URL` and
`HERMITBOX_BRIDGE_TOKEN` as celld Worker vars/secrets; do not commit values. The image must
already be allowed by the node's policy.

## Test

`bun run integration:e2e` runs the Worker with a pinned public celld release, together with real
Hermitbox/Docker/Postgres/S3. Unit tests verify the SDK transport, identity and credential
stripping. No native ctx.container backend is claimed.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../.github/assets/divider-dark.png">
    <img alt="" src="../../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../../README.md), sandboxes on Linux hosts you own. [Apache-2.0](../../LICENSES/Apache-2.0.txt).
