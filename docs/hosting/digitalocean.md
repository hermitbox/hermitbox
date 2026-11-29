---
title: Host on DigitalOcean
---

# Host on DigitalOcean

Deploy Hermitbox on a DigitalOcean Droplet with persistent disk using cloud-init. DigitalOcean
App Platform has no persistent volumes, so it cannot retain a complete Hermitbox install. Follow
[Host on your own machine](own-machine.md) with the shipped cloud-init user data to keep state
across restarts.

The rented-machine path installs its container engine and host firewall policy; it attaches no
KVM device. Container admission must enforce that policy. Read
[DigitalOcean App Platform notes](index.md#digitalocean-app-platform) and
[tiers and guarantees](index.md#tiers-and-guarantees) for storage limits and tier details.

Reach the service through an SSH tunnel or your HTTPS endpoint once it is healthy. Its welcome
page shows the first-start key location in the journal and the configured tier; enter the key
there, then choose a [caller guide](../get-started/connect.md).
