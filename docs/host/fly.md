---
title: Host on Fly.io
---

# Host on Fly.io

Deploy Hermitbox on a single Fly.io Machine with a persistent state volume.

[Use the Fly Launch configuration](../../deploy/platforms/fly/fly.toml).

Launch one Machine with the persistent volume. Fly chooses the app name. The initial key appears once in Monitoring → Logs; keep the volume on replacement.

Read [the full setup](../hosting.md#flyio) and [what is tested](../hosting.md#how-this-is-tested) before deploying.
[What runs on managed platforms](../hosting.md#tiers-and-guarantees) applies here.

Open the service's address when it is healthy. Its welcome page states the key location and
configured tier; enter the key there to connect, then choose a [caller guide](../connect.md).
