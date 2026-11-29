<!-- SPDX-License-Identifier: Apache-2.0 -->

# Prepared native engine patch

Adds a Hermitbox public-API container backend to denoland/celld 0.6.3.

Base: denoland/celld `8702f6d186c77698dbfb30cf29e3b1922a88f008`, public release 0.6.3.
Apply `change.patch` in a fresh checkout:

```sh
# Check that this directory's change.patch applies, then apply it.
git apply --check <patch-file>
git apply <patch-file>
```

The checker checks out exactly that source, applies the patch and builds the executable. It never
changes the reference checkout or contacts upstream maintainers:

```sh
bun integrations/celld/upstream/check.ts <output-dir>
```

## What the patch adds

The container coordinator keeps ownership, inactivity, instance ceilings, monitoring and release.
A `ContainerBackend` seam has the current local Docker implementation and a remote public-API
implementation.

The latter selects `CELLD_CONTAINER_BACKEND=hermitbox`, `HERMITBOX_API_URL`, `HERMITBOX_API_KEY`,
and explicit private TCP ports such as `CELLD_HERMITBOX_PORTS=8080`. HTTPS is required except on
loopback; redirects are refused.

`CELLD_HERMITBOX_IMAGES` optionally maps celld content references to published images allowed by
the Hermitbox host. The CI dev example shares a Docker image store with Hermitbox, so its
unchanged Dockerfile's built content reference is available directly. The public API receives
environment, resources, network policy and private ports; host isolation remains authoritative.

## Limits

This prepared backend is restricted to celld's single-node dev store (or a configuration without
a distributed bucket). Production distributed ownership needs an explicit remote fencing handoff
before enabling it.

OCI runtime and DNS overrides, root process signals and remote exec are refused explicitly. The
current local engine retains all of those operations.

A private, fsynced journal tracks remote sandbox identities and pending creation keys. Uncertain
creation blocks replacement and startup until reconciled. Old sandboxes must be deleted and absent
before another is created.

Neither credentials nor command environments enter the journal. Parent directory and journal
symlinks and public permissions are refused. These limits are deliberate fail-closed boundaries,
not claims of full Docker compatibility.

Private journal operations use a default-refusing capability on celld's injected filesystem.
The POSIX host implementation retains private modes, no-follow reads and fsynced atomic
replacement. Creation keys and timing use the execution-domain RNG and clock.

## How this is tested

Locked cargo check and all three filesystem journal tests pass against the public release; the
journal tests cover symlinks, public modes, bounds and stale temporary state on a real filesystem.
The patch applies cleanly to the unmodified reference checkout.

CI builds the refined executable and passes the release's unchanged examples/container Worker,
Python server and Dockerfile on both engines, n=30 each on the same host and executable profile.
Backend-start p90 is 154 ms on the local engine and 233 ms through Hermitbox; warm HTTP p90 is
5.72 and 7.24 ms. See [docker-api.md](../../../docs/guides/docker-clients.md) for all samples, costs and the
separate unshipped spike.
