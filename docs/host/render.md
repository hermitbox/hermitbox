---
title: Host on Render
---

[Deploy on Render](https://render.com/deploy?repo=https://github.com/hermitbox/hermitbox).

It builds the repository Dockerfile and retains its state disk and managed Postgres. Find the generated key in the service Environment settings.

Read [the full setup and what is tested](../hosting.md#render) before deploying.
[What runs on managed platforms](../hosting.md#tiers-and-guarantees) applies here.

Open the service's address when it is healthy. Its welcome page states the key location and
configured tier; enter the key there to connect, then choose a [caller guide](../connect.md).
