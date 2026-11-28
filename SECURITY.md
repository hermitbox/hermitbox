# Security

Please don't open a public issue for a security problem.

## Reporting

Report it privately on GitHub: **[Report a vulnerability](https://github.com/hermitbox/hermitbox/security/advisories/new)**,
or by email to `security@hermitbox.dev`.
Say what is affected, how to reproduce it, and what someone could do with it. You will hear back,
and you'll be told when it is fixed and whether you want to be credited.

hermitboxd runs as root beside Docker's socket on every host of a fleet, so a way past its mutual
TLS, out of a workload's data directory, or around the limits it puts on workloads is what matters
most. [The threat model](docs/threat-model.md) says what it is meant to hold, against whom.

## Scope

This repository: hermitboxd, the control service, the edge, the CLI, the SDKs, their deploy files
and their releases. Only the latest release is supported; a fix is a new release.
