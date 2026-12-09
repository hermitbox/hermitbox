---
title: Hermitbox on Cloudflare
description: Run Hermitbox control, edge, and container sandboxes on Cloudflare Workers, Durable Objects, R2, and Containers with no Linux server of your own.
agent: >-
  Deploy Hermitbox to my Cloudflare account. Run `hermitbox deploy cloudflare` (pass `--name`,
  `--domain`, or `--dockerfile` only if I ask), complete any browser sign-in prompt if asked,
  confirm `https://<worker-url>/healthz` answers `"status":"ok"`, and verify with
  `hermitbox run -- echo hello`. Never copy `HERMITBOX_API_KEY` or `HERMITBOX_TOKEN_SECRET` into
  a file or this chat.
---

<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Hermitbox on Cloudflare

Hermitbox runs its control plane, HTTPS edge proxy, and container sandboxes directly in a Cloudflare
Workers Paid account using Workers, Durable Objects, R2, and Cloudflare Containers, with no Linux
server of your own to install or maintain.

Every sandbox runs in a Cloudflare Container (`engine: "cloudflare"`) driven by `HermitboxControl`
and `HermitboxContainer` Durable Objects from [`deploy/platforms/cloudflare`](../../deploy/platforms/cloudflare/README.md).
The default base image is Cloudflare's managed `cloudflare/debian-trixie` image; passing
`--dockerfile` swaps in your own sandbox image containing `sandbox-shim`.

## One command

```sh
curl -fsSL https://hbx.sh | sh
export PATH="$HOME/.local/bin:$PATH"
hermitbox deploy cloudflare
```

When `CLOUDFLARE_API_TOKEN` is unset, `hermitbox deploy cloudflare` runs `wrangler login` in your
browser. When signed in, it:

1. Stages the standalone Wrangler template (`package.json`, `wrangler.jsonc`,
   `generated/worker.mjs`, and `Dockerfile`) into your local state directory (or `--dir`).
2. Creates `<worker-name>-snapshots` in R2 when R2 is enabled on the account (or disables R2
   directory backups cleanly if R2 is not enabled yet).
3. Generates random `HERMITBOX_API_KEY` and `HERMITBOX_TOKEN_SECRET` values, uploads them atomically
   with `wrangler deploy --secrets-file`, and never logs or commits them.
4. Waits for `https://<worker-url>/healthz` to return `"status":"ok"` eight times in a row, a
   second apart, and saves the endpoint and API key for subsequent `hermitbox` commands (unless
   `--no-save-config` is passed). For a few seconds after a deploy, workers.dev answers some
   requests with Cloudflare's plain-text `error code: 1042` while the new route reaches every edge;
   the wait outlasts it.

Verify the live deployment and inspect capabilities:

```sh
hermitbox run -- echo hello
hermitbox doctor
```

| Option | Default | What it does |
| --- | --- | --- |
| `--name <worker-name>` | `hermitbox` | Worker name (`hermitbox-<name>` or custom subdomain/route name) and `<worker-name>-snapshots` R2 bucket prefix |
| `--domain <hostname>` | `workers.dev` | Attach a Cloudflare custom domain route (`custom_domain: true`) and set `HERMITBOX_PUBLIC_ORIGIN` to `https://<hostname>` |
| `--dockerfile <path>` | `cloudflare/debian-trixie` | Build sandboxes from a custom `Dockerfile` instead of the default Cloudflare managed image |
| `--dir <path>` | `~/.local/share/hermitbox/deploy/cloudflare/<name>` | Directory where Wrangler files are staged (`--secrets-file` is kept outside in `~/.local/state/hermitbox/deploy/cloudflare`) |
| `--check` | Off | Print the deployment plan JSON without writing files or calling Cloudflare |
| `--no-save-config` | Off | Skip updating `~/.config/hermitbox/client.json` |

Non-interactive CI or scripted deployments can authenticate by setting `CLOUDFLARE_API_TOKEN` (and
`CLOUDFLARE_ACCOUNT_ID` if your token spans multiple accounts).

## One button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/hermitbox/hermitbox/tree/main/deploy/platforms/cloudflare)

Cloudflare prompts for `HERMITBOX_API_KEY` as a required Worker secret during the Deploy to
Cloudflare flow. Generate a random high-entropy secret and avoid sharing it in logs or chat. After
the deploy completes:

```sh
curl -fsS https://<worker-url>/healthz
```

Once it answers `"status":"ok"` (an `error code: 1042` in the first seconds means Cloudflare is
still publishing the route; try again), point the CLI at it:

```sh
export HERMITBOX_API_URL=https://<worker-url>
export HERMITBOX_API_KEY=<api-key>
hermitbox run -- echo hello
```

## Tiers, guarantees and what is off

Cloudflare Containers enforces real container isolation per instance and reports capabilities
truthfully without falling back to a weaker guarantee:

| Capability or tier | Status | Notes |
| --- | --- | --- |
| `container` tier | On | `engine: "cloudflare"`, `rootless: true`, limits `lite` (0.0625 vCPU, 256 MiB memory, 2 GB disk) through `standard-4` (4 vCPU, 12 GiB memory, 20 GB disk) |
| `process`, `wasm`, `gvisor`, `vm` tiers | Off | Refused by name when requested |
| Memory, CPU, network, PID limits | On | Mapped to fixed Cloudflare Container instance types (`memory-limit`, `cpu-limit`, `private-network`, `private-pids`) |
| `host-firewall` guarantee | Conditional | Reported `true` only when an outbound hostname allowlist/policy or `network: "none"` is enforced via `ContainerProxy`. HTTPS through an allowlist or denylist is re-signed with Cloudflare's CA, which the sandbox trusts: Node (npm, Wrangler) through `NODE_EXTRA_CA_CERTS`, and curl, git, OpenSSL and pip through the system bundle, which the boot shell extends when the sandbox has an entrypoint |
| Own kernel, memory sleep, separate users, browser sandbox | Off | `own-kernel`, `memory-sleep`, `separate-users`, and `browser-sandbox` are refused by name |
| Command execution, files, TCP ports | On | HTTP/WebSocket command execution (each command gets the sandbox's environment and secrets under its own), file read/write/transfer, and container TCP port forwarding |
| Sleep and wake | Conditional | A sleep sends the workload `SIGTERM`, waits up to 10 seconds for it to exit (then kills it), saves `/data` to R2 with whatever the workload wrote on its way out, and destroys the container; a wake restores `/data` before the entrypoint runs. The boot shell stays PID 1 and runs the entrypoint as its child so the container outlives the workload until `/data` is saved. If R2 doesn't take the archive, the sleep answers `502 backend_failed` naming `SNAPSHOTS` and the container is kept, its workload stopped and `/data` on its disk, until a sleep saves it or the sandbox is deleted: sleeping again saves it, a wake or a request to one of its ports runs the workload again on the same disk, and an inactivity sleep retries at each expiry. A sleep needs R2 and an explicit entrypoint (the Hermitbox SDK supplies one): without R2, `sleep` is refused (`unsupported_capability`, missing `SNAPSHOTS`), without an entrypoint it is refused naming `entrypoint`, and in either case an inactivity sleep stops the container without keeping `/data`. Waking a running sandbox changes nothing, unless a failed sleep holds it |
| Directory snapshots and forks | Conditional | Backed by R2 via `SNAPSHOTS` when R2 is enabled: `DirectoryBackup` when the sandbox image ships `sandbox-shim`, a `tar` archive of `/data` otherwise (as on `cloudflare/debian-trixie`) |
| Host bind mounts, CIDR rules, arbitrary OCI images | Off | `localBinds`, CIDR egress filters, arbitrary undeclared registries, built-in tools, and interactive PTY streams are refused by name |
| Container log streaming (`logs`) | Off | Read Worker and container output in Cloudflare Workers Logs / Observability (`observability.enabled`) |

## Remove a deploy

Deleting the Worker leaves its Container application running and billing, so remove both, from the
staging directory (`--dir`, or `~/.local/share/hermitbox/deploy/cloudflare/<worker-name>`):

```sh
npx wrangler delete
npx wrangler containers list                  # the id of hermitbox-sandbox
npx wrangler containers delete <id>
npx wrangler r2 bucket delete <worker-name>-snapshots   # once emptied in the dashboard
```

`hermitbox deploy cloudflare` prints the same commands as `remove` in its result.

## How this is verified

- Offline and CI checks run Wrangler JSON Schema validation on [`wrangler.jsonc`](../../deploy/platforms/cloudflare/wrangler.jsonc) (`control/tools/hosting-validate.ts`), bundle drift detection on `generated/worker.mjs`, `wrangler deploy --dry-run` for both `cloudflare/debian-trixie` and custom `Dockerfile` builds, standalone compiled CLI `--check`, and the `integrations/cloudflare` and `cli` test suites.
- Live deployment to a remote Cloudflare account requires Cloudflare credentials (`Workers Paid`) and is not run automatically in unauthenticated CI.

[Cloudflare Workers](https://developers.cloudflare.com/workers/),
[Cloudflare Containers](https://developers.cloudflare.com/containers/),
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/).
