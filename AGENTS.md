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

## Screens and words

Every page, demo, string and line of documentation is written with these in mind, not checked
afterwards.

**The test.** Every pixel and every word has a reason. If it doesn't tell the person where they
are, what state things are in, or what to do next, cut it. If it only shows that we knew how to
make it, cut it.

Screens:

- No eyebrows: no small uppercase or monospace labels, numbers or `//` above a heading.
- No stack in the copy. Write about the person's task, never our build tool, our architecture or
  the brief we were given ("runs in a Durable Object", "no mocks", "your upload is in the queue").
- No fake status. A badge only for a state that is unusual and changing (error, disconnected,
  syncing 3 left). Nothing pulses unless work is in flight.
- No purple, gradients, glowing blobs or glass blur, and not the over-correction either (cream
  paper, an editorial serif, terracotta).
- No card in a card, no notched tabs, no grid of identical cards: spacing and type size make the
  order.
- No emoji in headings, buttons or bullets.
- No marketing verbs (elevate, supercharge, unleash, streamline, empower, unlock, transform,
  seamless, intuitive), no taglines, no hint that repeats its button, no disabled button labelled
  with an instruction.

Words (pages, docs, READMEs, commits and pull requests):

- Short. Say what the person can do, then stop. A sentence that only qualifies the one before it
  goes.
- Like a person wrote it: plain, specific, casual where the place is casual. No "not X but Y", no
  closing line that repeats the point, no "To be clear", no stacked caveats, no lists of three
  for rhythm, no em dashes.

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
  `release.yml` tags and publishes it once CI passes on that commit of `main` and `main` has a
  recent green full `Nightly` run (`scripts/check-release-nightly.py`). A manual `workflow_dispatch`
  of `release.yml` with `urgent: true` is the only way to skip the Nightly check; it records that
  in the run summary and release notes while keeping every other release check. Never push a tag by
  hand.
- It raises every version field `scripts/version-only.py` lists (the manifests, both lockfiles'
  `hermitboxd` and `hermitbox-agent`, the agent's OpenAPI document, the generated `release.ts`, the
  Action's pin and the image tags) and changes nothing else, so its proof and its push to main run
  the short set (CI, below). A field left behind, or any other edit, runs everything.
- `release.yml` builds `x86_64` and `aarch64` in parallel, reusing thin-LTO Docker layers from
  GHCR (`buildcache-release-*`) and content-addressed `process-tools` and `vm-artifacts` outputs
  from `cache.hbx.sh` (R2).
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
- **Main is the proof.** A pull request merges once its own checks pass: its title, and the quick
  checks for the files it changes. Same-repository pull requests skip Acceptance, VM experiments
  and Rootless engines (main proves them); fork pull requests keep full scope. Closing or merging
  a pull request cancels its in-flight runs. Main's ruleset requires only the title check. Worker
  branch names start with `k` followed by a digit or with `codex/`, ignoring case. A push to one
  runs CI's quick jobs, and Any host, VM experiments and Rootless engines skip every job. A push to
  any other branch but main runs no CI: its pull request tests it. Anyone who wants an answer before
  merging can dispatch the four proving workflows on a branch (`gh workflow run <file> --ref <branch>`):
  each runs what the branch's changes reach, and when the last finishes, `proof.yml` posts `proof`.
  A red run on main is fixed first: nothing else lands until main is green again, and a release
  waits for it.
- **Per-change runs narrow to what changed, against each suite's last green main commit**:
  `scripts/changed-suites.sh` decides through `.github/actions/changed-suites` for pull requests,
  worker pushes, proofs, and ordinary pushes to `main`. On `main`, `scripts/changed-suites-base.py`
  finds each workflow's last green `main` push ancestor of `HEAD^1`, so intermediate cancelled or
  failed pushes can never leave a gap. A file nobody named reaches every suite. Pure docs/site
  changes (`docs_only`) run CI's checks and docs/site validation without Rust or Docker builds;
  TypeScript/CLI/stack changes skip Rust, VM and engines; Rust changes skip workspaces and run VM
  experiments only for VM files. Non-release CI compiles Rust with `cargo-nextest`, `mold`, and
  `CARGO_PROFILE_RELEASE_LTO=false` / `CODEGEN_UNITS=16`; releases keep thin LTO and 1 codegen unit.
- **Nightly proves the full matrix, and releases require it**: `.github/workflows/nightly.yml`
  runs daily (and on dispatch) across all four workflows with `full_matrix: true` — all 30 stack
  templates, all 19 coding agents (sharded across 4 files), gVisor, cloud-init, all 13 Linux
  distributions, 30 native/VM startup samples per cohort, 30/60 VM spike boots, and both rootless
  engines — while also warming GHCR's thin-LTO release caches and R2's content-addressed build
  cache. On ordinary per-change `main` pushes, Acceptance runs core Hermitbox E2E plus 4
  representative stack families (and any stack or coding-agent suite whose files changed), parallelized
  acceptance builds (`build`, `build-daemon`, `build-templates`) and split consumer jobs (`tiers-wasm`,
  `tiers-nodes`, `hosting`, `integrations`), Any host runs representative distros plus expanded
  server-preset checks with 1 startup sample per cohort (full 13 distros when installer or process-tools
  files change), and gVisor runs when gVisor files change.
- **A change that only raises the version runs a short set**, as a proof and as a push to main:
  `scripts/version-only.py` decides from its content, against `HEAD^1`, and the action passes
  `release` to `changed-suites.sh`. CI runs its checks and workspaces, the VM image helper's
  `--locked` build, the schema checks, and Acceptance's thin-LTO build alone (verifying the version
  the image's programs say and populating `:buildcache-release-amd64`); Any host builds the host
  bundle and refreshes `process-tools` and `vm-artifacts` in R2 while skipping acceptance and arm64;
  VM experiments and Rootless engines skip. Main takes it only when the parent's newest push runs of
  all four workflows succeeded, and otherwise runs everything.
- **On main a newer push replaces only waiting non-release pushes** across CI, Any host, VM
  experiments, Rootless engines and CodeQL. Each workflow uses workflow-level `concurrency` with
  `cancel-in-progress: false` (`push-main`), so an already-started run always finishes while GitHub
  keeps only the newest waiting push (and `changed-suites-base.py` covers any skipped waiting commits
  against each workflow's last green `main` push). Release commits (`Release ...`, keeping
  `Cargo.toml` dependency bumps inside `push-main`) get an isolated `release-<sha>` group (L-070),
  and re-runs get `rerun-<run_id>-<run_attempt>`. Schedule, dispatches and `Nightly` keep distinct
  literal-prefix groups apart from pushes.
- **Caches live on Cloudflare R2 and GHCR, off GitHub's 10 GB cache**: Rust jobs compile through
  `sccache` (`.github/actions/rust-build-cache`) over WebDAV at `https://cache.hbx.sh/sccache/hermitbox`,
  while CI Acceptance, Any host, and Release share content-addressed `process-tools`,
  `process-tools-sources`, `vm-artifacts`, `vm-upstream`, `debug-daemon`, `template-images`, and
  `host-bundle` outputs through `scripts/build-artifact-cache.py` at `https://cache.hbx.sh/builds/`.
  Bundle, intermediate, and template keys exclude or normalize version fields so version-only
  releases reuse them verbatim and stamp immutable versioned URLs (`stamp-archive`) at release
  time, and non-VM `Any host` runs skip `vm-artifacts` and reuse the newest verified ancestor from
  R2 (`fetch-ancestor`). Trusted `main` runs exchange a GitHub OIDC token at `/token` for a
  short-lived write session; pull requests and forks are read-only. Docker builds use BuildKit
  registry caches in GHCR (`ghcr.io/hermitbox/hermitboxd:buildcache-*`), with `Dockerfile`'s
  `deps-manifests` stage normalizing workspace versions to `0.0.0` so version bumps keep the
  compiled dependency layer.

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

Only what was checked against the code and is wrong, and only what a user of hermitbox would meet.
Every finding the review has goes in that one review, none held for the next. One finding per
cause: the same fault in several places is one finding that names them all. Each says the request,
setting or sequence that reaches it.

### Severity
- **P0:** data lost or overwritten, a copy of a sandbox that could run twice, a sandbox that reaches
  the host or another sandbox, a secret exposed, or installing or releasing broken for everyone.
- **P1:** wrong on an ordinary path. A verb that fails or does the wrong thing. A requested
  isolation, capability or limit dropped or weakened without a refusal. An error swallowed, so the
  caller is told it worked. A resource that is never freed.
- **P2:** real, but only through a race between requests, a setting nobody sets by default, or a
  failure while recovering from another. Reported only when it does what a P0 does; otherwise
  left out.
- Nothing else: style, naming, comments, wording, a test that could be added, a refactor, a fault
  with no path that reaches it, or anything CI already reports.

### Where the bar is higher
- `examples/`, `templates/` and `docs/`: P0 and P1 on what the example is there to show. A demo's
  limits, cookies, timers and fallbacks under rare timing are left out.

### Bugs
- Wrong behaviour on an ordinary path, an error swallowed. A verb that stopped being idempotent. A
  retry of a verb that isn't safe to repeat (kill, delete, fence, exec, transfers).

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

### On a review after new commits
- Review the commits since the last review, not the whole pull request again: P0 and P1 in what
  they changed, and P0 anywhere.
- Never raise again what a thread already raised, answered or resolved, under another title or
  with more evidence.

Never: praise, a summary of the diff, or a finding below the bar to fill a review.
