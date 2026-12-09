# The sandbox agent

Commands, files, terminals and ports reach a sandbox through a small agent that runs inside it,
`hermitbox-agent`. This page is for anyone calling the agent's API without an SDK, or reviewing
what it trusts: its capabilities and routes, ports, logs and keys, and the version 2 routes.

`hermitbox-agent` runs as PID 1, as the image's user and within the sandbox's resource limits.
The node mounts its static binary read-only, so images need no installed shell or file utilities
for agent operations. The original image entrypoint remains a supervised child. SDK-created
sandboxes use the agent itself to stay alive.

Control owns creation, placement, sleep, wake, network changes, snapshots and deletion. Running
commands, processes, terminals, data and runtime port forwarding go directly through the edge to
the agent. After token warmup, these SDK operations make zero control calls and zero SQL
queries. Token renewal and lifecycle still contact control.

The node announces `agent`, `files` and `network-policy` before control sends their new fields.
Every supported node runs the agent. The v1 node wire retains its published endpoints.

## Capabilities and routing

`POST /v1/sandboxes/{id}/token` requires the project's API key and returns a sandbox capability,
expiry, epoch, public key and agent base URL. Capabilities expire within five minutes, are bound
to one sandbox and epoch, and enforce project execution and spare-port limits. The node's
private ML-DSA-65 key stays in the container's private bootstrap environment; records, labels,
responses and logs never contain it. Child process environments omit the bootstrap entry.

The SDK caches its capability, renews it before expiry, and invalidates it on lifecycle refresh.
HTTP uses `Authorization: Bearer <token>`. Websockets offer `hermitbox` and `hermitbox-token.<token>` as
subprotocols; the negotiated subprotocol is `hermitbox`. TLS verification remains enabled.

The edge verifies capabilities locally before wake. The only private API on
`https://<sandbox-id>.<public-domain>` is `/_hermitbox/`. A local one-box installation also accepts
`http://localhost/sandboxes/<sandbox-id>/_hermitbox/`. Unexposed application ports return 404.
Ready requests do not ask control for permission again. Route-only edge capabilities can list
port assignments but cannot run commands or read data.

## HTTP and websocket API

All paths below start with `/_hermitbox`. The committed Rust schema is
[agent/openapi.json](../../agent/openapi.json); node capabilities remain in the node schema.

| Operation | Path |
| --- | --- |
| Start or list processes | `POST` or `GET /processes` |
| Process metadata | `GET /processes/{id}` |
| Wait for completion | `GET /processes/{id}/wait` |
| Write or close stdin | `POST` or `DELETE /processes/{id}/stdin` |
| Signal or resize | `POST /processes/{id}/signal` or `/resize` |
| Output | `GET /processes/{id}/output` (NDJSON), `/ws` (websocket) |
| Interactive PTY | websocket `/terminal` |
| Read, write or delete data | `GET`, `PUT` or `DELETE /files/content?path=<path>` |
| List or stat data | `GET /files/list?path=<path>`, `/files/stat?path=<path>` |
| Create directory or move | `POST /files/mkdir`, `/files/move` |
| Watch a directory | websocket `/files/watch?path=<path>` |
| Transfer from or to an HTTP URL | `POST /files/upload`, `/files/download` |
| Issue a short file URL | `POST /files/token` |
| Expose or list ports | `POST` or `GET /ports` |
| Unexpose | `DELETE /ports/{port}` |
| Health | `GET /health` |

Starting a process accepts `command` as an argv array or shell string, `env`, `cwd`, `stdin`,
`pty`, `cols`, `rows` and an optional timeout in seconds. Supply `Idempotency-Key`; the SDK
generates one. A reused key with a different body is refused. Requests never retry a mutation.
Processes outlive disconnected clients. Completion waits for the actual process and output,
including commands that close stdout and stderr early. Signals address the process group.

Output events carry base64 byte chunks, followed by an exit result. Detached replay is bounded
to 1 MiB. A slow subscriber has a bounded queue, and is detached after backpressure times out.
Results expose truncation. SDK collected output and line buffers are bounded; use `stream()`
for large or indefinitely long output. PTYs provide a controlling terminal and support resize.
A `/terminal` socket starts a new shell and owns it: when the socket closes, the shell's process
group gets `SIGHUP`, then `SIGKILL` if it still runs after five seconds. A process attached through
`/processes/{id}/ws` keeps running when its socket closes.

Files stream without a total body-size cap; JSON requests are limited to 1 MiB. Paths are
relative to persistent data, opened with descriptor-relative walks that refuse parent symlinks,
special files and traversal. A watch first sends `ready`, then `change` messages; overflow is
explicit.

URL transfers accept only HTTP and HTTPS destinations without user information. They resolve the
hostname before connecting, and refuse every non-public answer (including loopback, private,
link-local and multicast addresses). They pin connections to that first answer set. Redirects and
transfer-client proxy overrides are disabled; HTTPS certificate and hostname verification remain
enabled. This applies to container, process and Wasm agents.

`files.url(path, 'GET' | 'PUT')` returns a capability URL bound to that path and method for at
most one minute, and never beyond the parent token. Treat the URL as a credential until it
expires.

## Ports, activity and network

`sparePorts` reserves edge-only host bindings at creation, three by default. Projects reserve
their quota for these bindings up front. `expose(port)` assigns a spare, with no restart or spec
update, and returns:

- `<public-origin>/sandboxes/<sandbox-id>/ports/<port>` on a node with a public origin (every
  server-preset node and the release image);
- `https://<sandbox-id>-<port>.<public-domain>` elsewhere.

Exhaustion returns 409 `no_spare_port`. Unexpose closes existing forwards and frees the slot.

Assignments survive agent restart in an atomic checkpoint. A target header checked by the agent
stops a stale hostname from reaching a reused slot; it is removed before the application sees the
request.

On the process tier, the agent also proves the connected application socket belongs to its
supervisor tree before sending request bytes. Foreign sockets are refused even for the same
UID. This proxy check does not isolate direct guest networking; Internet-enabled process
workloads must be mutually trusted as described in [process-tier.md](process-tier.md).

Activity stays in agent memory and is checkpointed once per second. Existing node heartbeats
carry activity and assignments to control and edge polling. Idle upkeep honors recent activity
and active streams; the sandbox's absolute TTL still applies.

`network: 'none'` removes outbound connectivity while retaining private node and edge ingress.
Rootful Docker and Podman use isolated internal bridges; supported rootless Docker uses a
loopback-only namespace and the protected agent's private exec transport. Missing support is
refused by name. `box.network('internet' | 'none')` changes the policy while retaining persistent
data. It replaces compute, so running processes and terminals end. The SDK invalidates the old
capability. Hostname policy depends on the tier
([tiers.md](tiers.md#policy-and-convenience-tools)).

The node's file feature supplies read, write, list and stat while compute is stopped or sleeping.
The SDK selects that path automatically. Interactive operations use the agent and can wake a
sleeping sandbox. MCP uses the same capability boundary.

## Logs, keys and TLS

Public exec forwards through the edge to the agent, and so do public logs of a running sandbox.
Entrypoint output is replayed from a bounded persistent logbook; a slow live reader receives an
explicit gap. Logs of a sandbox that isn't running are read from that logbook through the node's
file feature, without waking it. Private activity, port and log checkpoints are hidden from normal
listings and watch events. Stopped file writes use the sandbox's configured owner, so the agent
can update them after start.

The supervisor disables process dumps and same-user proc inspection before loading its private
material. Signing keys live outside sandbox data under the node state directory, mode 0600,
and survive compute replacement within the same epoch. A placement change uses a new key.
The fleet join script installs the trusted agent before starting the node. Control serves its
installed agent from the Rust-owned default path, or `HERMITBOX_AGENT_BIN` when configured.

For the HTTPS sandbox hostnames, configure `HERMITBOX_EDGE_AGENT_TLS_CERT` and
`HERMITBOX_EDGE_AGENT_TLS_KEY` with paths to a trusted wildcard certificate and its private key.
The edge terminates TLS only for agent and exposed-port hostnames; ordinary TLS routes remain
pass-through. A platform TLS terminator can instead forward to the HTTP front. Localhost SDK
URLs use the HTTP alias. TLS verification is never disabled. Health reads wait for the agent
after wake before a user mutation is forwarded.

[speed.md](speed.md) records measured cohorts and their limits.

## Field API version 2

Authenticated health announces `apiVersion: 2`. SDKs check it before every new route family,
cache that answer per capability, and invalidate it after lifecycle changes. New routes are:

| Operation | Path |
| --- | --- |
| Readiness: kind port/log/exit, timeout seconds | `POST /processes/{id}/ready` |
| Kill every running owned process | `POST /processes/kill-all` |
| Open a cwd/env shell session | `POST /shells` |
| Run a command with timeout | `POST /shells/{id}/run` |
| Close the shell | `DELETE /shells/{id}` |
| Glob find, regex grep/replace, chmod | `POST /files/find`, `/grep`, `/replace`, `/chmod` |
| Stream a directory tar | `GET` or `PUT /files/archive?path=<path>` |

Readiness never selects an outside address. Process listeners must belong to the supervisor;
VM probes use that VM network. Log waits search bytes per stream, including split UTF-8,
with a 1 MiB capture bound. Timeout and early exit have distinct structured codes. One-shot
SDK stdin writes bounded chunks then closes once; partial delivery is an uncertain mutation.

Shells use one pipe-driven read/eval process, serialize commands, encode each frame and capture
independent random stdout/stderr sentinels. This preserves cwd, env, functions, exact exit codes
and separate streams. There are at most 32 sessions; output is bounded to 1 MiB per
stream. A timeout or framing failure closes the session. Intentional exit returns its real code.

Searches refuse links/special files, scan at most 100,000 entries and 64 MiB total, with 1 MiB
per text file and response. Regexes have a linear-time engine and a 1 MiB compile bound.

Replace treats replacement text literally and retains ordinary file modes. Tar transfers preserve
files and empty directories, refuse links/devices/traversal and special permission bits, cap
packed and expanded bytes at 256 MiB and entries at 100,000.

Two archive slots bound anonymous on-disk spools; a download keeps its slot until the body ends.
Blocking file work is tracked and drained before VM stop/snapshot. Local SDK disk walks also hold
no-follow parent descriptors. Sync hashes content and upserts changes; it never deletes remote
data.

Process agents also report `processIpcScoped: true` after installing their own
Landlock abstract-socket scope. The field is absent otherwise, including legacy agents.
It describes an enforced IPC primitive, not native-tool availability or isolation from
unscoped legacy peers; `toolsVersion` and `kernelsVersion` remain API versions.

Health also lists `browserEngines`, the engines `POST /_hermitbox/browser` understands
(`chromium`, `lightpanda`, `kitesurf`). That route takes an optional `{"engine": …}` and answers with the
engine it serves; an agent without the field predates the choice and serves Chromium, so the SDKs
refuse another engine there.

### Git

Git tokens stay in the one-call process environment and a host-scoped helper, never a URL or
credential file. Hooks, global/system config, redirects and trace environment settings are
disabled for helper calls; results redact the token and refuse incomplete parsed stdout.
On wasm, a transient loopback bridge adapts Git HTTP to the VM fetch stack, retains the original
HTTPS remote and terminates after the call. VM network policy and upstream TLS remain in force.
Container hostname egress is enforced by the host bridge. Process sandboxes take it where their
node announces kernel network policy ([bpf.md](bpf.md)); wasm refuses it explicitly.

Wasm Git clones keep their object database in the VM's persistent guest filesystem, through Git's
separate-git-dir option; checkout files stay in persistent data. This avoids the host mount's
read-only object-write limitation without relaxing permissions. Both are retained by stop and
snapshot. Git network helpers have a five-minute default timeout with per-call overrides, and
disable automatic background maintenance/GC. Virtual Git HTTP request bodies are bounded by the
16 MiB guest frame limit.

## How this is tested

A Postgres regression counts actual queries for the agent path above. Rust tests execute real
local processes, PTYs, websocket streams, notifications, safe file walks, file capabilities and
spare-slot reuse. The Docker acceptance suite exercises the TypeScript, synchronous Python,
asynchronous Python and Rust handles through a real node and edge in CI.
