---
title: Host on your own machine
---

# Host on your own machine

Deploy Hermitbox on any Linux server with persistent disk using cloud-init.

Supply [the shipped cloud-init user data](../../deploy/platforms/cloud-init/user-data.yaml)
to the machine. It runs the installer and image startup once.

## Verify and connect

The default service address is HTTP on loopback: use an SSH tunnel to reach `127.0.0.1:8080`.
Public HTTPS requires your existing DNS/TLS setup and `HERMITBOX_PUBLIC_URL`.

Open the service address through that tunnel or your verified HTTPS endpoint. Welcome states
the first-start key location in the journal and the configured tier. Enter the key there,
then choose a [caller guide](../get-started/connect.md).

## Host requirements

This server path needs root, systemd, Docker and the host firewall policy. On a host without
them, the [installer](../get-started/install.md) selects a preset that fits, an ordinary user's included.
The image uses container isolation when that engine and policy are available; a requested
unavailable capability is refused.

Keep the state directory. See [operations](../guides/operate.md) and
[the full machine setup](index.md#a-machine-of-your-own).
