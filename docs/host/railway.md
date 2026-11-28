---
title: Host on Railway
---

# Host on Railway

Deploy Hermitbox on Railway as one service with one state volume, from Template Composer fields.

[Prepare the Railway fields](../../deploy/platforms/railway/template.md).

Paste the documented fields into Railway's Template Composer, attach one state volume and generate a domain. Find the generated bootstrap key in service Variables. Railway templates are account-owned.

Read [the full setup](../hosting.md#railway) and [what is tested](../hosting.md#how-this-is-tested) before deploying.
[What runs on managed platforms](../hosting.md#tiers-and-guarantees) applies here.

Open the service's address when it is healthy. Its welcome page states the key location and
configured tier; enter the key there to connect, then choose a [caller guide](../connect.md).
