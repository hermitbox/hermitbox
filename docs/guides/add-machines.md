<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Machine providers

Machine providers let Hermitbox acquire and release Linux fleet hosts automatically on Hetzner,
Boat, or manually managed SSH machines. Control records an acquisition identity before contacting
any provider, so a lost reply never rents a second host.

A lost create reply becomes uncertain: reconciliation finds its deployment/acquisition labels
before any further action. If nothing is visible, it waits rather than risking another paid host.
Boat additionally receives its native Idempotency-Key. Manual SSH uses a root-owned acquisition
marker and strict host verification.

Only the enrollment token control minted binds a node to an acquisition; labels confer no trust.
One-time join secrets are derived with HMAC-SHA256 from an environment key and the acquisition UUID; only their hashes reach Postgres.
Provider tokens are never stored in Postgres or exposed by operator responses.

## Hetzner

Hetzner attaches an existing private network and firewall and runs cloud-init with the join line.
Its dynamic x86 catalog and gross hourly/monthly quotes come from the provider's server-types and
pricing endpoints. Quotes cover the server, not extra public IP charges, traffic, taxes specific to
an account, or other extras. Prices are preserved with acquisition/release events, never private
business constants. See [Hetzner API](https://docs.hetzner.cloud/reference/cloud).

## Boat

Boat exposes VM creation, file and command endpoints, but its published API has no geographic region
selector or live price catalog. The operator supplies a logical region and explicit shape/price
catalog. A bootstrap first proves Docker and a working systemd, then installs the configured private
network and verifies a private address before joining. Boat support has not been verified on a
live Boat VM. Credentials go through its authenticated file endpoint into a
0600 bootstrap file, never the command-history string; the file is deleted after execution.
See [Boat API](https://docs.boat.dev/openapi/boat-v1.yaml).

## Manual hosts

Manual hosts require a private IP, an SSH key and a pretrusted `known_hosts` entry. They are joined
with the same token flow but are never returned by control. Unknown provider hosts are reported as
orphans and retained. Failed, unused acquisitions can be cancelled through the operator API/CLI;
cancellation revokes enrollment under a row lock before deleting a known rental. Joined hosts must
use the ordinary drain/release path.

## Fly Machines

No Fly Machines adapter is shipped. Fly Machines have an exec API and private networking, but
whether a Machine image supports the Docker daemon, kernel controls and systemd that `hermitboxd`
uses as a fleet node is unverified. See [Machines API](https://fly.io/docs/machines/api/) and
[remote builders](https://fly.io/docs/reference/remote-builder/).

## Releases

Releases preserve all live local archive copies in the object store before removing a placement,
not only the latest snapshot. Active sandboxes keep a draining host alive. Lost/quarantined nodes,
manual nodes, unknown observed copies, insufficient healthy regional minimums, and missing stored
copies prevent release. Provider deletion is tracked through uncertainty and retried by the same
host identity; Hetzner waits for its GET to return not-found. No provider timeout declares a node lost.

## Join measurements

A join is measured from the durable acquire timestamp to the first authenticated, reconciled,
runtime-up, nonduplicate heartbeat accepted by Postgres. The trigger binds through the consumed
enrollment token, and CI logs `acquireToHealthySeconds` with its sample count. Percentiles need
repeated independent runs; none are published yet.

## How this is tested

CI's live Hetzner test reads the repository secret `HERMITBOX_HETZNER_TOKEN` only on pushes to
`refs/heads/main`. Branch pushes and pull requests run the other suites without provider
credentials, and the step skips visibly when the secret is absent.

The test creates a temporary network, firewall and SSH keys, restricts public ingress to the
runner's SSH address, and uses strict known-host tunnels for bootstrap, node API and snapshot
storage. It acquires and releases the host with the operator CLI and runs a real sandbox through
the public SDK, with an edge on the runner forwarding the sandbox's agent port through the
tunnel. Cleanup deletes only resources the test created.

The rented host installs the released CLI and joins only on a release-signed bootstrap offer, so
a change to the join script or `daemon.json` takes effect in this test after the next release. A
commit that raises the version skips it with a notice until its release exists.
