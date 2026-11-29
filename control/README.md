<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Hermitbox control

<p>
  <a href="../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

Control places sandboxes on nodes, owns epochs and durable intent in Postgres, and keeps snapshots in an S3-compatible store. Nodes enroll and heartbeat over mutual TLS. Only an operator declares a host lost; silence changes health and stops new placements.

Run `bun install --frozen-lockfile` at the repository root, then `bun control/src/main.ts`. Build the daemon separately with `cargo build --locked`. Start a local Postgres instance:

```sh
# A local Postgres for development, reachable only from this machine.
docker run -d --name hermitbox-postgres \
  -e POSTGRES_USER=hermitbox \
  -e POSTGRES_PASSWORD=local-only \
  -e POSTGRES_DB=hermitbox \
  -p 127.0.0.1:5432:5432 \
  postgres:17-alpine

# Point control at it.
export DATABASE_URL=postgres://hermitbox:local-only@127.0.0.1:5432/hermitbox
```

Supply a fleet CA certificate and its PKCS#8 private key as `HERMITBOX_CA_CERT` and `HERMITBOX_CA_KEY`, an operator token of at least 32 characters, and the store credentials. Keep private values in a secret store or a mode-0600 service environment file. Control applies its numbered migrations at startup. Every deployment has its own CA and database.

| Variable                                             | Default                                    | Meaning                                                                                                                                    |
| ---------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| DATABASE_URL                                         | required                                   | Postgres URL                                                                                                                               |
| HERMITBOX_DEPLOYMENT                                 | hermitbox                                  | Stable deployment name                                                                                                                     |
| HERMITBOX_NODE_LISTEN                                | 127.0.0.1:8443                             | Private HTTPS node listener                                                                                                                |
| HERMITBOX_OPERATOR_LISTEN                            | 127.0.0.1:8081                             | Private operator listener                                                                                                                  |
| HERMITBOX_API_LISTEN                                 | 127.0.0.1:8082                             | Public API listener                                                                                                                        |
| HERMITBOX_CA_CERT, HERMITBOX_CA_KEY                  | required                                   | Fleet CA PEMs; escaped newlines accepted                                                                                                   |
| HERMITBOX_OPERATOR_TOKEN                             | required                                   | Operator bearer credential                                                                                                                 |
| HERMITBOX_SECRET_KEYS                                | a key derived from the provider seal key   | Comma-separated `id:key` (32 base64url bytes) keys sealing sandbox secrets at rest; the first seals, every one opens. Presets generate one |
| HERMITBOX_ENDPOINT_HOSTS                             | 127.0.0.1,localhost                        | Comma-separated certificate names and IPs                                                                                                  |
| HERMITBOX_JOIN_URL                                   | first endpoint host and node listener port | HTTPS URL hosts join through                                                                                                               |
| HERMITBOX_HERMITBOXD_BIN                             | /usr/local/bin/hermitboxd                  | Daemon handed to joining hosts; release signature beside it                                                                                |
| HERMITBOX_REGION_MAP                                 | empty                                      | Comma-separated source:destination mappings, or a JSON object                                                                              |
| HERMITBOX_PLACEMENT                                  | balanced                                   | balanced, binpack or spread                                                                                                                |
| HERMITBOX_HEADROOM_MB                                | 0                                          | Memory reserved for moves                                                                                                                  |
| HERMITBOX_MEMORY_OVERCOMMIT                          | 4                                          | Placed memory / allocatable memory                                                                                                         |
| HERMITBOX_CPU_OVERCOMMIT                             | 1                                          | CPU admission multiplier                                                                                                                   |
| HERMITBOX_CPU_PRESSURE                               | 0.8                                        | Balanced placement pressure boundary                                                                                                       |
| HERMITBOX_DISK_OVERCOMMIT                            | 1                                          | Disk admission multiplier                                                                                                                  |
| HERMITBOX_CPU_MILLIS_PER_GB                          | 250                                        | CPU reservation when absent from a spec                                                                                                    |
| HERMITBOX_HEARTBEAT_SECONDS                          | 5                                          | Node heartbeat interval                                                                                                                    |
| HERMITBOX_LEASE_SECONDS                              | 120                                        | Execution lease, after fences                                                                                                              |
| HERMITBOX_SUSPECT_SECONDS                            | 15                                         | Silence excludes new placements                                                                                                            |
| HERMITBOX_UNAVAILABLE_SECONDS                        | 45                                         | Silence marks observations unavailable                                                                                                     |
| HERMITBOX_NODE_CERT_DAYS                             | 30                                         | Node certificate lifetime                                                                                                                  |
| HERMITBOX_RENEW_DAYS                                 | 10                                         | Remaining lifetime that triggers renewal                                                                                                   |
| HERMITBOX_SUSPEND                                    | off                                        | on uses suspend where the node announces it                                                                                                |
| HERMITBOX_UPGRADES                                   | on                                         | Offer a signed daemon to older nodes                                                                                                       |
| S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY | required                                   | S3-compatible archive store                                                                                                                |
| S3_RUNTIME_ENDPOINT                                  | S3_ENDPOINT                                | Store address reachable from nodes                                                                                                         |
| S3_REGION                                            | auto                                       | Signing region                                                                                                                             |

## Upkeep

Upkeep runs every minute: health and probes, unfinished placements, archives, deleted copies,
local-copy trimming, old events, TTL deletion and idle sleep. An exec, start, wake or edge session
counts as activity.

TTL is measured from creation; missing TTL means forever. Missing idle means no automatic sleep.

Snapshots stop application writes before copying. Rest uploads a snapshot before releasing local
data. Wake restores a resting sandbox under a new epoch.

## Join a host

For a host to join, install the current Hermitbox CLI from the project's independent release
distribution on that host. Set `HERMITBOX_OPERATOR_API` to the operator listener and
`HERMITBOX_OPERATOR_TOKEN` on the operator machine, then run
`bun cli/src/main.ts node token <region>`.

Run its command on the new host as a user who can use sudo:

```sh
export HERMITBOX_JOIN_TOKEN='<token>'

sudo --preserve-env=HERMITBOX_JOIN_TOKEN hermitbox node join
```

Never pass the token as `sudo HERMITBOX_JOIN_TOKEN=<token> hermitbox …`: that puts it in sudo's
own arguments, which every account on the host can read while the join runs.

The local CLI pins the fleet CA for transport, verifies the bootstrap with its compiled release
keys and refuses rollback or unsigned code. That signed bootstrap pins both daemon and agent
digests before installing or executing either, then installs Docker/nftables and enrolls the node.
`--verify-only` authenticates and checks the files without installing them.

Append `--allow-image <trusted-prefix>` for each image prefix the host can run. Empty policy
refuses every image. Preview builds without a release bootstrap signature fail closed for remote
joining; normal one-box installation uses its independently supplied local binaries.

`node ls`, `node drain <id>`, `node events` and the lifecycle commands use the same authenticated
operator API.

## Test

`bun run check` runs Biome, TypeScript, generated node-schema drift checks and unit tests. Set
`DATABASE_URL` to a local test Postgres with permission to create databases so the database suites
run. `bun run e2e` uses Docker, an S3 store, and debug/static daemons named by `HERMITBOXD_BIN` and
`HERMITBOXD_STATIC_BIN`.

## Projects and units

`hermitbox project create --max-units 5 --max-running 3 --max-ttl 2h --expires-in 24h` creates an
isolated project. `hermitbox key create --project <id>` prints a new key once. Operator HTTP routes
live at `/operator/v1/projects` on the same private listener and use the operator token.
POST accepts a name, limits and `key: true` to return a key with the project. GET lists projects;
GET/PATCH/DELETE `/{id}` reads, updates or deletes one; POST `/{id}/freeze` and `/unfreeze` change
admission; GET `/{id}/usage` reports effective limits and usage. Public GET `/v1/project` is
scoped to the caller's key. CLI project ls/get/set/freeze/unfreeze/rm/usage map to these routes.

| Limit              | Deployment default variable             | Counts or bounds                                                   |
| ------------------ | --------------------------------------- | ------------------------------------------------------------------ |
| maxUnits           | HERMITBOX_PROJECT_MAX_UNITS             | Units with compute reserved                                        |
| maxSandboxes       | HERMITBOX_PROJECT_MAX_SANDBOXES         | Existing sandboxes in any state, including template backing copies |
| maxRunning         | HERMITBOX_PROJECT_MAX_RUNNING           | Compute reservations, including suspended memory                   |
| maxUnitsPerSandbox | HERMITBOX_PROJECT_MAX_UNITS_PER_SANDBOX | One sandbox's rounded units                                        |
| maxTtl             | HERMITBOX_PROJECT_MAX_TTL               | Lifetime seconds; supplies an omitted TTL                          |
| maxIdle            | HERMITBOX_PROJECT_MAX_IDLE              | Idle seconds; supplies an omitted idle timer                       |
| maxExecTimeout     | HERMITBOX_PROJECT_MAX_EXEC_TIMEOUT      | Public command timeout seconds                                     |
| maxSnapshots       | HERMITBOX_PROJECT_MAX_SNAPSHOTS         | Retained snapshots and in-progress capture slots                   |
| maxSnapshotBytes   | HERMITBOX_PROJECT_MAX_SNAPSHOT_BYTES    | Measured retained snapshot bytes                                   |
| maxEgressPorts     | HERMITBOX_PROJECT_MAX_EGRESS_PORTS      | Public ports across existing sandboxes                             |
| allowedImages      | HERMITBOX_PROJECT_ALLOWED_IMAGES        | Comma-separated prefixes, further bounded by host policy           |
| expiresAt          | HERMITBOX_PROJECT_EXPIRES_AT            | ISO timestamp; expiry deletes owned data and revokes keys          |

Every absent default is unlimited. Non-null columns override deployment defaults; null restores
inheritance. CLI set uses `--max-*` flags, `--allowed-images`, and `--expires-in`; numeric/image
`unlimited` resets inheritance. A refusal is 403 `limit_exceeded` with `details:{name,limit,current}`.

Freezing stops all project sandboxes and refuses public writes while permitting reads. Unfreezing
permits new starts; it does not restart them. Lower aggregate limits freeze excess usage during
upkeep, preserving data for reads.

Snapshots/events are owned through their sandbox; foreign IDs
answer 404 on every resource route, including logs, files and forks.

`HERMITBOX_UNIT_MEMORY_MB=512` and `HERMITBOX_UNIT_CPU_MILLIS=250` configure a unit. Public create accepts
`units` (default 1) or explicit resources rounded upward to whole units. `hermitbox node ls` includes
`unitsFree` on each node and regional totals, bounded by remaining memory and CPU after the
daemon's own and running reservations. Unknown execution/start outcomes retain their reservation
until a confirmed stop; they never create room for another concurrent admission.

## Public API

`HERMITBOX_API_LISTEN` defaults to `127.0.0.1:8082`. Use a trusted TLS reverse proxy for remote
API access. Set `HERMITBOX_PROJECT` (default `default`) and `HERMITBOX_PUBLIC_DOMAIN` (default `localhost`).
`hermitbox key create --name agent` uses the operator API and prints a new key once. Supply it as
`Authorization: Bearer <key>`; only its SHA256 is stored.

`hermitbox key ls` lists metadata and
`hermitbox key revoke <id>` immediately revokes it. The operator token is never a public API key.

| Method      | Path under /v1                                     | Result                                                                        |
| ----------- | -------------------------------------------------- | ----------------------------------------------------------------------------- |
| POST        | /sandboxes                                         | Create from exactly one image, snapshot or template; optional Idempotency-Key |
| GET         | /sandboxes                                         | Project sandboxes                                                             |
| GET, DELETE | /sandboxes/{id}                                    | View, or delete data and snapshots (`existed`)                                |
| POST        | /sandboxes/{id}/start, /stop, /sleep, /wake, /rest | Reached state; sleep/wake tier                                                |
| POST        | /sandboxes/{id}/exec                               | NDJSON stdout, stderr, exit; optional Idempotency-Key                         |
| GET         | /sandboxes/{id}/logs                               | NDJSON; tail, since, follow                                                   |
| GET, PUT    | /sandboxes/{id}/files/{path}                       | Base64 tar read; JSON dataBase64 write                                        |
| GET, PUT    | /sandboxes/{id}/file-chunks/{path}                 | Bounded offset/base64 tar transport used by SDK handles                       |
| POST, GET   | /sandboxes/{id}/snapshots                          | Capture or list                                                               |
| DELETE      | /sandboxes/{id}/snapshots/{snapshot}               | Delete snapshot                                                               |
| POST        | /snapshots/{snapshot}/sandboxes                    | Fork                                                                          |
| GET         | /sandboxes/{id}/endpoints                          | Private addresses and computed public hostname                                |
| GET         | /sandboxes/{id}/events                             | Ledger; optional since timestamp                                              |
| POST, GET   | /templates                                         | Warm an image on active nodes; list readiness                                 |

The committed OpenAPI document is in `control/openapi/hermitbox.openapi.json`. Run
`bun run openapi:generate` after schema changes. Errors use `{error:{code,message,details}}`.

Create accepts the node's resources/storage/restart shapes, entrypoint, env, secrets and labels;
public ports use `{name,port,protocol,audience}`. Isolation is container, process, wasm or vm; placement requires the node's announced tier. The
packages field accepts agentOS registry names only on wasm nodes advertising wasm-packages.
See [the tier comparison](../docs/reference/tiers.md) and [the agentOS backend](../docs/integrations/agentos.md).

The daemon's image policy and limits remain final authority. Defaults are one 512 MiB/250 CPU-millis unit,
1 GiB declared storage mounted at /data, no ports, no TTL/idle timer, start true.

`ttl` is seconds from creation: an expired sandbox answers gone immediately and upkeep deletes it.
`idle` is seconds since activity: upkeep sleeps it only with no live edge session.

Templates run
once on each active node, capture a snapshot and stop; upkeep retries unavailable copies and warms
new nodes. Template names are immutable: use a new name for another spec. Backing sandboxes are
excluded from ordinary listings. A template must have a ready copy before use.

Snapshots preserve
persistent data, not process memory; snapshot consistency requires a stopped application.

Exec forwards live output on nodes advertising exec-stream and retains buffered output on older nodes. An exec with an unknown
outcome remains fenced from automatic replay, including after a control restart. Inspect before
using a new key.

Per-command env runs env(1) inside the image. File transport uses sh, realpath,
tar and base64 inside the container, only under its persistent mount. Raw file writes retain their
48 KiB bound; the SDK handle uses the additive file-chunks route with bounded 32 KiB transfers
and no total SDK file bound. Chunk transport also needs mkdir, mktemp and dd.

`HERMITBOX_API_URL` and `HERMITBOX_API_KEY` configure `hermitbox sandbox` and `hermitbox run`; after up, an
owner-only `~/.config/hermitbox/client.json` supplies them without exports. Durations accept numeric
seconds or s/m/h/d strings, including sandbox exec --timeout 30s before its -- separator. Create accepts
`--image`, `--ttl`, `--idle`, `--stopped` or `--spec <json-file>` for the complete create body.
`hermitbox run --image alpine:3.22 -- echo hello` creates a temporary shell image, executes and deletes
it, preserving the command's exit status. `--snapshot` first forks a stopped copy and rests it;
the snapshot and retaining sandbox ids are written to stderr. Delete that sandbox when you finish.

## Edge protocol

Set `HERMITBOX_EDGE_TOKEN` to the same secret on control and each edge. If absent, all /edge/v1
requests are refused. This token is independent of public keys and the operator token.
`HERMITBOX_EDGE_PORT_RANGE` is `20000-20100` by default. Keep this API listener on a private network.

Every request names an edge in x-edge-id. GET /edge/v1/routes returns routes and the database's
monotonic x-routes-version; the edge sends x-routes-held only after applying all of a version.
ETags avoid unchanged bodies. POST /wake, /ping-wake, /idle, /sessions and /visits handle wake and
activity.

The contract is control/openapi/edge.openapi.json; generated edge types are checked
for drift. See edge/README.md and docs/reference/edge.md for fronts, network policy and measurements.

Public port views now include publicPort. Container-only private UDP still works; the public
edge accepts TCP. An unready or sleeping route names 0.0.0.0:0. A running public sandbox is
shown as starting while counted edges catch up. This display barrier never declares a node lost.

## Release binaries and bootstrap

`bun run release:build` compiles `hermitbox`, `hermitbox-control`, and `hermitbox-edge` and packs
`hermitbox-control-assets.tar.gz`. Set `HERMITBOX_ASSET_DIR` to the extracted control directory for a
compiled control process; without it, source runs use files beside the modules. The directory
contains migrations, join.sh and daemon.json. The release workflow also packs both SDKs and the
public/edge contracts before checksumming and attesting the assets. SDK versions match Cargo.toml.

`HERMITBOX_BOOTSTRAP_API_KEY` is optional and has no default. Up generates it in control.env (0600);
control inserts only its hash once with name initial. Revocation survives control restarts.

The bootstrap key is never logged by control. Up records its one-time display before printing, so a
crash there might require a new operator-created key. Node enrollment retains its existing private
identity files; the invoking user also gets only the public API credential in a private CLI
file after up drops privileges. See docs/guides/operate.md for both storage exceptions.

## Machine providers

Provider calls use only the operator listener. These commands expose their state:

```sh
# List a region's shapes from a provider.
hermitbox node shapes <region> --provider hetzner

# Acquire a host; keep the same key when retrying an uncertain answer.
hermitbox node acquire <region> \
  --provider hetzner \
  --shape <catalog-name> \
  --idempotency-key <key>

# Follow an acquisition, then release the node it made.
hermitbox node acquisition <id>
hermitbox node release <node>

# Cancel an unused enrollment and return its known rental.
hermitbox node cancel-acquisition <id>
```

| Provider | Environment and preparation                                                                                                                                                                                                                                                                                                                                                   |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hetzner  | `HERMITBOX_HETZNER_TOKEN`, `HERMITBOX_HETZNER_NETWORK_ID`, `HERMITBOX_HETZNER_FIREWALL_ID`, `HERMITBOX_HETZNER_SSH_KEYS` (JSON array of registered key ids/names); optional `HERMITBOX_HETZNER_IMAGE` (Ubuntu 24.04 by default). Create the private network/subnet, firewall and SSH key once. Allow private control/node/S3 traffic and required outbound bootstrap traffic. |
| Boat     | `HERMITBOX_BOAT_TOKEN`, `HERMITBOX_BOAT_REGION` (logical grouping only), `HERMITBOX_BOAT_SHAPES` (JSON shape/price catalog), `HERMITBOX_BOAT_NETWORK_SETUP`, `HERMITBOX_BOAT_PRIVATE_ADDRESS_COMMAND`. Supply your private-network bootstrap. Docker and systemd must prove usable before enrollment; an unproven VM is retained for inspection or explicit cancellation.     |
| Manual   | `HERMITBOX_MANUAL_ADDRESS` (private IP), `HERMITBOX_MANUAL_SHAPE` (JSON shape), optional `HERMITBOX_MANUAL_REGION`, `HERMITBOX_MANUAL_SSH_ADDRESS`, `HERMITBOX_MANUAL_SSH_KEY` (path), `HERMITBOX_MANUAL_SSH_USER`, `HERMITBOX_MANUAL_SSH_PORT`. Install the SSH host key in known_hosts beforehand. This host is never released.                                             |

Use a stable, backed-up `HERMITBOX_PROVIDER_SEAL_KEY` (at least 32 characters) to derive pending
one-time enrollment secrets. Its fallback is the operator token; rotating that token without
retaining the seal key invalidates pending enrollments.

Provider credentials remain in the process environment. Set `HERMITBOX_PROVIDER_ALLOW_IMAGES` to explicit comma-separated host policy
prefixes; it defaults to empty. Enrollment still requires the ordinary one-time token.

Automatic growth/shrink is off until `HERMITBOX_AUTOSCALE=on`. Set `HERMITBOX_AUTOSCALE_REGIONS` to a JSON
region-to-provider map. Defaults: `HERMITBOX_REGION_MEMORY_FLOOR_MB=0`, `HERMITBOX_NODE_IDLE_SECONDS=3600`,
`HERMITBOX_REGION_MIN_NODES=1`. Two consecutive actual room refusals trigger one fitting rental;
a successful placement clears the streak. Pending acquisitions suppress additional growth.

Shrink drains, stores every live snapshot, retires, then returns only tracked managed hosts.
See [providers](../docs/guides/add-machines.md) for safety, limitations and measurement status.

## Experimental store lease

`HERMITBOX_STORE_LEASE=on` enables conditional-store authority only for nodes that advertise
store-lease after explicit host configuration. Term/renewal settings are
`HERMITBOX_STORE_LEASE_SECONDS=30` and `HERMITBOX_STORE_LEASE_RENEW_SECONDS=10`. Control first probes the
store's conditional writes, grants ephemeral URLs before starts, refreshes grants on upkeep,
and displaces a copy only after an expired-object CAS fence.

It keeps the node active and restores
a ready stored snapshot elsewhere under a new epoch. Missing data/capacity stays blocked.
[store-lease](../docs/reference/store-lease.md) documents the required cgroupfs/watchdog/non-suspending host
policy, maintenance effects, measured-versus-modeled costs, and fault experiments.

## Sandbox agents

Nodes with the installed static `hermitbox-agent` announce `agent`; control requests agent bootstrap
only after seeing that feature. `files` and `network-policy` separately announce stopped data
access and internal bridges. Each sandbox receives an expiring capability through the project's
authenticated token endpoint.

The SDK sends its project key only to control, then talks to the
agent through the edge. Ready commands, terminals, watches, files and expose never query Postgres.

The edge announces its agent feature when polling routes. Old edges receive the previous route
list. New lists contain public verification keys and port manifests; short-lived route-only
capabilities are added after persistence and never stored in route JSON.

Agent activity and
spare assignments travel on existing node heartbeats. Projects reserve spare-port quota at
creation, with no quota query on expose. See [the agent contract](../docs/reference/sandbox-agent.md).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../.github/assets/divider-dark.png">
    <img alt="" src="../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../LICENSE.md).
