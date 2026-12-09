# Contributing

[AGENTS.md](AGENTS.md) holds the rules every change follows, for people and agents alike; this page
is how to work on hermitbox.

## What every change keeps

[How hermitbox decides](AGENTS.md#how-hermitbox-decides) is short and comes before any feature. In one
breath: installing stays one command that asks nothing; hosts differ by preset, not by options; a
capability works as an ordinary user first, and root, Docker and KVM only add to it; a request
never gets a weaker isolation than it named without being told; and hermitbox wraps maintained
open-source software, with its licence recorded, before anyone writes a replacement. A pull
request that breaks one of these says so in its description and why nothing else worked.

## Setup and tests

The Rust `rust-toolchain.toml` names, which rustup installs, on Linux (hermitboxd uses Linux-only
APIs; on macOS, work in a Linux container or VM).

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo clippy --locked -- -D warnings                 # as the release builds, without the fake runtime
# Python 3.11+ stages the real wasm test dependency; use a new destination once per clone.
python3 scripts/fetch-agentos.py /tmp/hermitbox-agentos-test-assets
HERMITBOX_AGENTOS_DISTRIBUTION=/tmp/hermitbox-agentos-test-assets cargo test --locked
sudo cargo test --locked --test docker -- --ignored   # against a real Docker daemon
cargo deny --locked check
```

The wasm case runs as your normal user against the checksum-pinned sidecar; missing assets fail
setup. Reuse the staged directory on later test runs. Docker and full end-to-end acceptance run
in CI.

When `cargo deny` refuses a crate version that crates.io yanked, on a lockfile line your change
didn't touch, `python3 scripts/unyank.py` moves every lockfile in the repository, templates
included, to the newest version that isn't yanked.

The process tier's kernel programs are C in `bpf/`, embedded as the committed
`bpf/network.bpf.o`. After changing the C, run `sh bpf/build.sh` (Ubuntu 24.04's `clang-18`,
`llvm-18` and `libbpf-dev`) and commit the object; CI rebuilds it and requires the same bytes.
`sudo cargo test --locked --lib bpf:: -- --ignored` loads them into your kernel.

The structure rules are `scripts/check-structure.ts` from cubepals/cubepals, pinned, run here against
`structure-baseline.json`. CI's `Structure` step shows how to run it.
`bun install --frozen-lockfile` and `bun run check` check every TypeScript workspace;
`bun run e2e` uses real Docker, Postgres and S3, as detailed in AGENTS.md.

## How changes land

`main` is the trunk. Branch from it, keep the change small, and open a pull request. Same-repository
pull requests run quick checks for the files they change (full acceptance, VM and rootless engine
suites prove the change on `main`, and `nightly.yml` proves the full stack, coding-agent, gVisor,
cloud-init and 13-distro matrix every night). Pull requests are squash-merged, so the title becomes
the commit on `main`: a plain sentence about what changes, of 50 characters or fewer. `main` keeps
a linear history.

Commit subjects follow the same rule, which [lefthook](https://lefthook.dev)'s `commit-msg` hook
checks (`lefthook.yml`, `scripts/check-subject.sh`), with `scripts/check-mentions.sh` for names
GitHub would turn into mentions. Install it once per clone, with Node:

```sh
npx lefthook@2.1.15 install
```

Before the first public release, update protocol shapes and every caller together. Regenerate
the specs with `HERMITBOXD_WRITE_SCHEMA=1 cargo test --lib protocol::schema` and commit `openapi/`.
Compatibility within a major version starts at the first public release.

A release is a pull request that raises `version` in `Cargo.toml`; [AGENTS.md](AGENTS.md#releases) describes publication after it merges and the required green Nightly run.

## Your contribution's licence

hermitbox is published under [AGPL-3.0-only](LICENSE.md). What a customer embeds or copies into their
own project (`sdk/`, `integrations/`, `action/` and `templates/stacks/`) is
[Apache-2.0](LICENSES/Apache-2.0.txt); [REUSE.toml](REUSE.toml) says which applies to each file.

Before your first pull request is merged, you sign the [Individual Contributor License
Agreement](cla/INDIVIDUAL.md) once, against your GitHub account; the pull request asks you to.
You keep the copyright in your contribution and license it to The Hermitbox Authors
([NOTICE](NOTICE)), who may publish it under the project's licences and under other terms.

Each Rust file opens with two SPDX lines, its copyright and its license, above its `//!` comment;
everything else is covered by [REUSE.toml](REUSE.toml). CI runs `reuse lint`, so a new `.rs` file
needs them:

```rust
// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only
```

## Conduct and security

Everyone here follows the [code of conduct](CODE_OF_CONDUCT.md). Security problems are reported privately, as [SECURITY.md](SECURITY.md)
says, never in an issue. Where to get help is in [SUPPORT.md](SUPPORT.md).
