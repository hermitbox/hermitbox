# Persisted format fixtures

These fixtures record the bytes written by the current node:

- `workload-full.json`, `workload-minimal.json`: a workload's record (`workloads/<id>/workload.json`),
  one full and one minimal, both with the selected isolation tier
- `snapshot.json`: a local snapshot's description (`workloads/<id>/snapshots/<snapshot>/snapshot.json`)
- `ports.json`: released host ports still in quarantine
- `node.json`: the fleet identity (`identity/node.json`)
- `trial.json`, `failed.json`: self-upgrade's state (`upgrade/`)
- `label-record.json`: the `blocklyd.record` label on a container, on one line as the label holds it

`tests/formats.rs` reads each into today's types and checks it holds the values it was written
from, then writes those values again and checks the bytes match.

When a format changes before launch, update its readers, writers and fixtures together.
Review the byte diff alongside the schema change. To generate a new fixture, add its case
to `tests/formats.rs` and run:

    BLOCKLYD_WRITE_FIXTURES=1 cargo test --locked --test formats

The generator writes only missing fixtures.

The bytes are serde_json's, so `biome.json` leaves this directory unformatted.

`release-signature/` holds an Ed25519 public key and a signature over a different release
statement. The release trust tests verify that the node rejects a signature signed for the
wrong purpose.
