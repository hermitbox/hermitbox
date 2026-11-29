---
title: Host on DigitalOcean
description: Deploy Hermitbox on a DigitalOcean Droplet with cloud-init user data, keeping its state on the Droplet's disk.
---

# Host on DigitalOcean

Deploy Hermitbox on a DigitalOcean Droplet with the shipped
[cloud-init user data](../../deploy/platforms/cloud-init/user-data.yaml). Its state stays on the
Droplet's disk across restarts.

Hermitbox has no DigitalOcean Marketplace image or App Platform button. App Platform has no
persistent volumes, so it can't keep a complete install.

## Create the Droplet

1. Create a Droplet from Ubuntu 24.04 or 26.04, the releases CI boots this file on. Give it at
   least two vCPUs and 4 GiB of memory, the size CI tests.
2. Paste [user-data.yaml](../../deploy/platforms/cloud-init/user-data.yaml) as the Droplet's user
   data. It runs once as root and installs Hermitbox with the release image.
3. Connect over SSH once the Droplet is up, and follow
   [Host on your own machine](own-machine.md#verify-and-connect) to reach the welcome page.

## Verify the install

On the Droplet:

```sh
curl -fsS http://127.0.0.1:8080/healthz
```

It answers with `"status":"ok"`.

## DigitalOcean notes

None of App Platform's three storage paths keeps a whole install:

- Managed Postgres leaves sandbox data ephemeral.
- Postgres with Spaces still loses local fleet identity.
- Keeping all state in the instance loses it on replacement.

For that reason Hermitbox ships no App Platform button or stateless app spec. A Droplet keeps all
state.

The Droplet path installs Docker and its host firewall policy, and attaches no KVM device.
Container admission must enforce that policy. See [Host on your own machine](own-machine.md) for
the rest of the setup.

[Storage limitations](https://docs.digitalocean.com/products/app-platform/how-to/store-data/),
[app specification](https://docs.digitalocean.com/products/app-platform/reference/app-spec/),
[pricing](https://www.digitalocean.com/pricing/app-platform).
