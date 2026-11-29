---
title: Host on Railway
description: Deploy Hermitbox on Railway as one service with one state volume, from Template Composer fields.
---

# Host on Railway

Deploy Hermitbox on Railway as one service with one state volume. The
[Railway fields](../../deploy/platforms/railway/template.md) list every value to paste.

A published Railway template for Hermitbox doesn't exist yet. Railway templates are owned by an
account, so you create the service from those fields yourself.

## Create the service

1. In Railway's Template Composer, or in a new project, add one service from the image the
   [Railway fields](../../deploy/platforms/railway/template.md) name, with one replica.
2. Add a volume at `/var/lib/hermitbox`, generate a domain with target port `8080`, and set the
   health check to `/healthz`.
3. Set the variables from the same file; outside Template Composer, leave out
   `HERMITBOX_BOOTSTRAP_API_KEY`, whose value is a template function. Start with 2 GiB of memory
   for embedded Postgres, the store and sandboxes, then deploy.

## Verify the service

```sh
curl -fsS https://<service-address>/healthz
```

It answers with `"status":"ok"`. Point the CLI at the service with its key and run
`hermitbox run -- echo hello`, as [Connect after deployment](index.md#connect-after-deployment)
shows.

## Railway notes

In a template, `HERMITBOX_BOOTSTRAP_API_KEY=${{secret(64)}}` generates the key. Find it in
**service → Variables**. On a service without that variable, read the `apiKey` the first
successful start prints once in the service log.

`RAILWAY_PUBLIC_DOMAIN` gives the HTTPS origin, and the fields also set `HERMITBOX_PUBLIC_URL`
from it.

Keep one instance, the image's root user, its writable container filesystem and its one state
volume across redeploys. Process admission still requires the kernel policy in
[Tiers and guarantees](index.md#tiers-and-guarantees); no user namespace, delegated cgroup, Docker
or KVM is assumed.

[Templates](https://docs.railway.com/templates),
[variable functions](https://docs.railway.com/variables/reference),
[volumes](https://docs.railway.com/volumes), [pricing](https://railway.com/pricing).
