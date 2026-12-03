# hermitbox

The guide for anyone changing this repository, agent or human. [CONTRIBUTING.md](CONTRIBUTING.md)
covers setup and tests; the rules below apply to every change.

hermitbox runs sandboxes on Linux hosts you own, one or many: it makes them from images and snapshots,
puts them to sleep and wakes them on a connection or an API call with their state kept, snapshots
and forks them, moves and rebuilds them, and keeps them off the host and off each other. Three
parts: `hermitboxd`, the daemon on each host (`src/`, Rust); the control service (`control/`,
TypeScript on Bun, Postgres); and the edge (`edge/`, TypeScript on Bun). A node never decides what
should run; control does. Control never touches a host but through `hermitboxd`'s API.

## How hermitbox decides

hermitbox adapts to the host. The host never has to adapt to hermitbox. These rules come before any
feature.

- **One command.** Installing hermitbox is one command that asks nothing, on every host hermitbox supports.
  The installer finds out where it is and takes the preset for it. A change that adds a step, a
  question or a required flag to installing is refused unless nothing else can work.
- **Presets, not options.** What differs between hosts is a named preset with one command in the
  documentation: an ordinary user with no root, a container, a server with root, a host with KVM,
  a node joining a fleet. A person names a preset only to overrule what was detected. A new
  setting takes its value from the host and stays off the first screen.
- **Rootless first.** A capability is built first to run as an ordinary user. Root, Docker, KVM
  and other host features turn on more: stronger isolation, images, virtual machines. None of
  them is needed for hermitbox to start.
- **Everything, by tier.** hermitbox aims to be the most complete sandbox platform: processes,
  containers, WebAssembly and virtual machines; shells, files, ports, browsers, desktops, SSH,
  mounts and interpreters. What a host can't give is off on that host alone, and hermitbox says which
  capability, why, and what would turn it on.
- **Never a weaker guarantee in silence.** A request that names an isolation or a capability gets
  it, or a refusal that names what is missing. hermitbox chooses a backend only when the request left
  the choice open, and says which it chose.
- **Wrap, don't hand-roll.** A browser, a virtual machine monitor, a desktop server, a container
  runtime, a language kernel: hermitbox wraps a maintained open-source one, at a pinned version, with
  its licence recorded in `docs/decisions.md` before it is used. Copyleft software runs as a
  separate program and is never linked or copied in. Writing our own needs a reason that no
  existing project answers, written in the same file.
- **Decide, record, go on.** Whoever makes a change takes the engineering decisions these rules
  leave open, records each in `docs/decisions.md` (one line: the choice and why) and continues. A
  maintainer is asked only about money, a licence that changes what hermitbox may ship, and anything
  that can't be undone.

## Protocol changes before and after launch

- **Before the first public release**, change a protocol, stored record, API or setting directly.
  Update every producer and consumer, the generated schemas and clients, and their tests in the
  same change. Remove code and tests whose only purpose is supporting an earlier shape.
- **From the first public release**, changes within a major version are additive. New fields
  are optional or defaulted. Nodes announce new request fields in `features` before a newer
  control plane sends them. Adjacent releases must interoperate.
- **The Rust types define the node protocol.** Regenerate `openapi/` with
  `HERMITBOXD_WRITE_SCHEMA=1 cargo test --lib protocol::schema`. Commit changes to the public
  API (`/v1`) and edge protocol (`/edge/v1`) with their OpenAPI documents and generated clients.
- **hermitbox links no other product's code.** A product built on hermitbox talks to it over its
  APIs only. hermitbox is AGPL-3.0-only, its SDKs and integrations Apache-2.0 ([NOTICE](NOTICE)).

## Business internals stay private

Costs, margins, prices, other products, strategy and tuning never go in this repository, its
commits, pull requests or issues. A number like that reaches hermitbox from its environment or its
configuration, and the code's default is a harmless one.

## Values from elsewhere

A value that belongs to another system is taken from that system, never typed out again: a
library's error codes and messages, a protocol's numbers (HTTP statuses, Docker Engine API answers),
an API's shapes, another module's enum or limit.

- **Import the owner's constant or type.** An HTTP status is `StatusCode`, never a number. A signal
  is `libc::SIGKILL`, and the exit it causes `runtime::exit_by(libc::SIGKILL)`, never 137. Another
  module's limit, label or enum is that module's item, imported.
- **When nothing exports it**, only its documentation gives it, it is one named constant in one
  place, with a comment saying where it comes from (the kernel's cpu.shares bounds and R2's PUT
  limit in `protocol/`).
- **Docker's answers are read once, in `runtime/docker.rs`,** and turned into `RuntimeError`'s
  variants. The rest of the crate matches variants, never a status or a message's text.
- **Tests take errors and answers from the real thing:** the real library, a real Docker in
  `tests/docker.rs`, a real Postgres in `control/`'s tests. The fake runtime answers with the same
  variants in its own words, not Docker's.
- `tests/formats.rs` and `tests/fixtures/` pin the wire and on-disk formats byte for byte, so they
  spell them out. CI's `Values from elsewhere` step greps for what a grep can see.
- **Durations** in TypeScript come from `control/src/durations.ts`, never written out.

## Structure

Code is formatted multi-line and readable: Biome at 80 columns and rustfmt's defaults at 100, so
one idea goes on one line and nothing is packed to the width. A source file at most about 1250
lines, an `impl` block, class or function at most about 750 (a Rust function at most 190), split
by concern before more is added, in its own `Move: …` change in which code moves and nothing else
does. No file or module called `utils`, `helpers`, `misc`, `common` or `shared`. A file over 50
lines opens with a doc comment (`//!` in Rust, `/** … */` in TypeScript) saying what it is for and
what it is not for. The file named after a split's directory lists every file in it under
``Parts (`dir/`):``. No cycle between modules. No comment saying who decided something or when.

CI's `Structure` step runs `scripts/check-structure.ts` from cubepals/cubepals, pinned, against
`structure-baseline.json` (with `--rust` for the crate). It is a ratchet: the baseline only
shrinks, and nobody adds an entry without saying why in it.

## Build, test, lint

```sh
cargo build --locked                                   # hermitboxd, debug (only debug takes HERMITBOXD_TEST_VERSION)
cargo test --locked                                    # unit, API, lifecycle, epochs, reconcile, resume, transfer; no root
cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings
cargo deny --locked check                              # deny.toml
sudo cargo test --locked --test docker -- --ignored    # a real Docker daemon, as root: CI runs it
bun install --frozen-lockfile                          # control/, edge/, cli/, sdk/typescript/
bun run check                                          # biome, typecheck, tests of every TypeScript workspace
bun run e2e                                            # control and edge against a real hermitboxd: Docker, Postgres and an S3 store (CI runs it)
```

Run what you changed before you push: `cargo test --locked` for Rust, `bun run check` for
TypeScript. The Docker-backed and end-to-end suites are CI's; say in the pull request that they
ran there, never that they passed on a machine where they didn't run.

## Releases

- A release is a pull request that raises `version` in `Cargo.toml`, and nothing else does.
  `release.yml` tags and publishes it once CI passes on that commit of `main`. Never push a tag by hand.
- It raises every version field `scripts/version-only.py` lists (the manifests, both lockfiles'
  `hermitboxd` and `hermitbox-agent`, the agent's OpenAPI document, the generated `release.ts`, the
  Action's pin and the image tags) and changes nothing else, so its proof and its push to main run
  the short set (CI, below). A field left behind, or any other edit, runs everything.
- The control service, the edge, the CLI and the SDKs release with the daemon, from the same tag.

## CI

A change isn't done when its PR is green. It is done when the runs it starts on `main` are green
too, the release included.

- **Workflows are code.** A change to `.github/workflows/` passes `actionlint` before it is
  pushed, and CI runs it again.
- **No new gate without asking.** A new required check, CI job or test system is a maintainer's
  decision. A change that adds more than a minute to CI says so in the pull request.
- **A failure outside the code is still a failure.** A registry's rate limit or an outage gets a
  fix (a mirror, a retry), not a rerun until it passes.
- **Main is the proof.** A pull request merges once its own checks pass: its title, and the
  suites its files reach (below). The four workflows (CI, Any host, Rootless engines and VM
  experiments) then run in full on main; pushes to main run everything but a version alone
  (below). A red run on main is fixed first: nothing else lands until main is green again, and a
  release waits for it. Main's ruleset requires only the title check. Worker branch names start
  with `k` followed by a digit or with `codex/`, ignoring case. A push to one runs CI's quick jobs,
  and Any host, VM experiments and Rootless engines skip every job. A push to any other branch
  but main runs no CI: its pull request tests it. CI checks only the title and
  body on a worker pull request from this repository, and uses full scope for fork pull requests.
  Anyone who wants an answer before merging can still dispatch the four on a branch
  (`gh workflow run <file> --ref <branch>`): each runs what the branch's changes reach (below),
  and when the last of them finishes, `proof.yml` posts the `proof` status on that commit.
- **A quick push, a proof or a pull request runs the suites its files reach**: a worker branch's
  files are those it changed since it left main, a pull request's those it changes against its
  base. `scripts/changed-suites.sh` decides, through `.github/actions/changed-suites`, for CI and
  for a proof's Any host, VM experiments and Rootless engines; their pull requests keep their own
  `changes` filters. A proof's CI runs acceptance and the gvisor tier only when the change reaches
  them, and Any host, VM experiments and Rootless engines skip every job but `changes` when it
  doesn't reach theirs: a docs-only proof runs CI's checks and workspaces alone, a TypeScript one
  adds acceptance and Any host (the CLI and the bundle compile control and the SDK), and a Rust one
  runs CI's Rust suites, acceptance, Any host and Rootless engines, and VM experiments only for the
  VM runtime's files. A CI job outside them
  still runs and passes with that suite's steps skipped, so the aggregate never sees it missing.
  A file nobody named there reaches everything. Other dispatches, the schedule and pushes to main
  run everything, but for a version alone.
- **A change that only raises the version runs a short set**, as a proof and as a push to main:
  `scripts/version-only.py` decides from its content, against the same base, and the action passes
  `release` to `changed-suites.sh`. CI runs its checks and workspaces (the CLI's build,
  `release:check`, `openapi:check`, `docs:check`), the VM image helper's `--locked` build, the schema
  checks (`protocol::schema` and the agent's) and Acceptance's build alone, which checks the version
  the image's programs say; Any host builds the host bundle and skips its acceptance and arm64; VM
  experiments and Rootless engines skip. Main takes it only when the parent's newest push runs of
  all four workflows succeeded, and otherwise runs everything.
- **On main a newer push replaces the older push's runs** in Any host, VM experiments and Rootless
  engines. CI's runs on main are never cancelled (a newer one waits, and only the newest waiting run
  is kept), because `release.yml` publishes only after CI passes on the release commit. Main's
  schedule and dispatches keep a group apart from its pushes.
- **Rust jobs compile through sccache** (`.github/actions/rust-build-cache`), from the cache the
  same job left on main's newest push. Only main's pushes publish one.

## Agents finish what they open

An agent working here, of any kind, has the whole task: it decides, records the decision and goes
on, and asks a maintainer only about money, accounts, a licence that changes what hermitbox may
ship, and anything public or one-way. A pull request is done when it is merged and the runs it
starts on `main` are green, not when it is open.

- **One owner.** Whoever opens a pull request lands it. Nobody else pushes to its branch while
  its owner is working on it.
- **Current.** When it conflicts, merge `main` into it; never rebase or force-push. Generated
  files (OpenAPI documents, clients, SDKs, reference docs) are regenerated, never hand-merged.
- **Answered.** Every review comment gets an answer, Codex's included: fix what is real, reply
  with what was checked where it isn't, and resolve the thread. All of them before it merges.
- **Fixed at the cause.** A red check is fixed where it breaks. A test is never skipped or
  disabled to get green, and a run is never repeated until it passes.
- **Merged, then watched.** It merges once its own checks pass: the agent squash-merges it
  itself, with no "Generated by" line and no `@` in the body, then watches the runs it starts on
  `main` (CI, below). A red one there is its own to fix, before anything else lands.
- **In order.** Changes that touch the same files are built one after another, or one lands before
  the next starts; never parallel pull requests that conflict.
- **Reported** with the merge commit and the runs on `main`.

## Commits

Signed, as their author. No attribution lines in commits or pull requests.

A commit's subject, and a pull request's title (the squash commit on `main`), says the change in
50 characters or fewer, with no closing period; the detail goes in the body. It says what changed,
plainly, never the motive. `scripts/check-subject.sh` enforces it, in lefthook's `commit-msg` hook,
in CI's `subject` job and in `title.yml`, which reruns when a title is edited and which main's
ruleset requires.

## No accidental mentions

Never put `@` before a name in a commit message or a pull request's title or body, not even inside
backticks: a squash merge copies the body into the commit, where `@s` mentions the GitHub user "s".
Write "the s selector" or "the player" instead. `scripts/check-mentions.sh` holds commits and
pull requests to it.

## Code Review Rules

Only what was checked against the code and is wrong:

### Bugs
- Wrong behaviour, broken edge cases, races, errors swallowed. A verb that stopped being
  idempotent. A retry of a verb that isn't safe to repeat (kill, delete, fence, exec, transfers).

### Security
- Anything a spec can relax of the host's policy (the hardening is the host's, never the
  request's). A walk that follows a link. A secret value in a record, a label, a log or a view.
  A listener bound to a public address. A certificate check loosened.

### Data
- A copy of a sandbox that could run twice (an epoch check missing on a mutating verb). A restore
  that touches the current data before it is whole. A snapshot's deletion that drops the only copy.

### The rules above
- A prelaunch shape change that leaves a caller or generated client using an obsolete shape.
  After the first public release, a breaking change within a major version or a new request field
  sent to a node before it announces support. Another product's code linked. A business number in
  the code.
- A step, a question or a required flag added to installing. Root, Docker or KVM made a condition
  of hermitbox starting. A requested isolation or capability replaced by a weaker one without a
  refusal. Something hand-written that a maintained open-source project already does, or a
  dependency used before its licence is recorded.

Never: praise, a summary of the diff, style, or anything CI already reports.
