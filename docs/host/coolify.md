---
title: Host on Coolify
---

# Host on Coolify

Deploy Hermitbox as a Docker Compose service on your existing Coolify host.

[Use the Compose service](../../deploy/platforms/coolify/compose.yaml).

Paste it into a Docker Compose Empty service on your existing Coolify host. Retain its named state volume. Coolify supplies the URL and generated key; find the key in service Configuration → Environment Variables.

Read [the full setup](../hosting.md#coolify) and [what is tested](../hosting.md#how-this-is-tested) before deploying.
[What runs on managed platforms](../hosting.md#tiers-and-guarantees) applies here.

Open the service's address when it is healthy. Its welcome page states the key location and
configured tier; enter the key there to connect, then choose a [caller guide](../connect.md).
