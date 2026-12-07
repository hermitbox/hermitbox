# A Linux machine behind one MCP URL

An MCP URL of your own with a Linux machine behind it, in a Durable Object.

A URL of your own that you add to any agent that speaks MCP. One click on the
demo's page makes it: a Linux machine inside one Cloudflare Durable Object, and
a URL that reaches only that machine. Your agent can run commands, read and
write files, snapshot the machine, rewind it and fork it. The machine sleeps
into the object's SQLite when no tool uses it, and the next tool call wakes it
with its files, memory and running processes.

[The showcase](https://github.com/hermitbox/hermitbox/blob/main/docs/showcases/get-your-own-mcp-url.md) rebuilds it in your own
Cloudflare account.

## Add it

Open the demo's page, `https://mcp.hermitbox.dev`, and click **get my MCP
URL**. The page shows your URL (`…/u/<secret>/mcp`) with one-click installs for Cursor and VS Code,
the Claude Code command and a config file entry; it shows it again when you come back, until the
URL's maximum age. In Claude Code:

```sh
claude mcp add --transport http hermitbox https://mcp.hermitbox.dev/u/<secret>/mcp
```

Clients that sign in with OAuth can use the shared URL instead,
`https://mcp.hermitbox.dev/mcp`: it asks you to approve the client in your
browser and then gives it a machine of its own.

## How it works

| The piece | Where it lives |
| --- | --- |
| Your URL | `src/urls.ts`: **get my MCP URL** sends a Turnstile token to `POST /api/urls`, which makes a sign-in and its machine and returns `/u/<secret>/mcp`, with a 32-byte secret. The gate keeps a SHA-256 of the secret, never the secret, and the URL works until the machine is deleted. Requests to it are served before OAuth, and the Worker logs no request URLs (`wrangler.toml`). |
| Sign-in (OAuth) | `src/worker.ts` and `src/authorize.ts`: [Cloudflare's OAuth provider](https://github.com/cloudflare/workers-oauth-provider) serves discovery, client registration and tokens. `/authorize` is the page that says which client is asking and where the sign-in goes back to, takes a Turnstile check, and on approval makes the sign-in's first machine. The token carries the sign-in's id and machine. |
| The MCP server | `src/server.ts`: the agents SDK's stateless `createMcpHandler` builds it for each request. Nothing lasts in an MCP session; everything lasts in the machines. |
| A machine | `src/machine.ts`: one Durable Object holding a Linux machine (`src/linux/`, the agent example's, with [unkernel](https://github.com/pithings/unkernel)'s Linux). It answers only the sign-in that made it. Its disk is rows in its SQLite, and it sleeps into the same database 20 seconds after the last tool call. |
| Snapshots | `src/linux/points.ts`: a snapshot copies the machine's disk rows and its memory from one instant, taken while the guest is paused. The machine is left asleep at that instant, and the next tool call wakes it there, processes and all: keeping it running would hold the guest's memory twice, more than a Durable Object has. A machine keeps its 3 newest. |
| Rewind | Drops the running kernel unsaved and puts the snapshot's rows back; the next tool call resumes from its memory: files, memory and processes as they were. |
| Fork | Copies a snapshot's rows into a new Durable Object, a machine of its own that the same sign-in can use with the `sandbox` argument. A `key` makes a retried fork give back the same machine. |

## The tools

The names, descriptions and input shapes are the Hermitbox SDK's sandbox
tools, so an agent that knows one knows the other. Each takes an optional
`sandbox`, the id of one of the sign-in's machines; left out, it is the first
one.

| Tool | Input |
| --- | --- |
| `sandbox_run` | `command`: an argument vector (`["sh", "-c", "..."]` for a shell line) |
| `sandbox_read` | `path` |
| `sandbox_write` | `path`, `text` |
| `sandbox_snapshot` | (none): returns the snapshot's `id` |
| `sandbox_rewind` | `snapshot` |
| `sandbox_fork` | `snapshot`, optional `key`: returns the new machine's `id` |
| `sandbox_sleep`, `sandbox_wake` | (none) |
| `sandbox_list` | (none): the sign-in's machines, their state and snapshots |

## Limits

Each machine has 64 MB of memory, 64 MB of disk, one CPU and no network, and
runs its kernel at most 10 minutes in all (sleeping doesn't count). A URL (or
sign-in) has at most 4 machines, forks included. Everything is deleted a day
after the URL's (or sign-in's) last use, and at its maximum age however often
it is used, and its URL and tokens stop working then too. The demo makes 40 an
hour, 5 per address, and keeps a number of machines alive at once, overall and
from one address (`src/limits.ts`). The maximum age and the two counts come
from the Worker's secrets `MCP_MAX_AGE_DAYS`, `MCP_LIVE_MACHINES` and
`MCP_ADDRESS_MACHINES`, with small defaults without them; a refusal says which
limit it met. It runs no model: the agent is yours.

What is rough:

- No JIT: guest programs run on unkernel's interpreter. A shell is quick;
  CPU-heavy programs are slow.
- No network in the guest.
- A fork keeps its parent's host name, because its memory is the parent's.
- This machine's isolation is WebAssembly's inside a V8 isolate. A
  microVM, gVisor or a container is a Hermitbox node's.

## Run it yourself

You need [Bun](https://bun.sh) and a Cloudflare account on the Workers paid
plan (Durable Objects with SQLite). From this directory:

```sh
bun install
cp .dev.vars.example .dev.vars   # Turnstile's test keys, and the local URL
bunx wrangler kv namespace create OAUTH_KV   # put its id in wrangler.toml
bunx wrangler dev                # http://localhost:8787/mcp
bun run check                    # types and tests
```

To deploy it to your account:

1. Make a KV namespace for `OAUTH_KV` and put its id in `wrangler.toml`.
2. Make a Turnstile widget for your Worker's hostname and put its site key in
   `wrangler.toml` (`TURNSTILE_SITE_KEY`), and your Worker's `/mcp` address in
   `MCP_URL`.
3. `bunx wrangler deploy`, then `bunx wrangler secret put TURNSTILE_SECRET`.

Or hand it to your agent:

```text
Read https://github.com/hermitbox/hermitbox/tree/main/examples/mcp and explain how one MCP URL
gives each sign-in a Linux machine in a Cloudflare Durable Object there, then deploy it to my own
Cloudflare account following its README.
```

## Files

- `src/worker.ts`: personal URLs first, then OAuth around `/mcp`, the sign-in page and the page.
- `src/urls.ts`, `src/path.ts`: making a personal URL and finding its sign-in.
- `src/authorize.ts`: the sign-in page.
- `src/server.ts`: the MCP server and its tools; forks.
- `src/machine.ts`: one machine's Durable Object.
- `src/gate.ts`: the caps on sign-ins and machines, and which machines each sign-in owns.
- `src/linux/`: the Linux machine, its disk, snapshots and rewind points.
- `src/limits.ts`: every limit in one place.
- `public/`: the page.

unkernel is `MIT AND GPL-2.0-only`: its SDK is MIT, its Linux kernel GPL-2.0.
This example runs a build from [hermitbox/unkernel](https://github.com/hermitbox/unkernel),
a fork of unkernel 0.3.0-261202-b033dc7 with one change to its JavaScript: in
Workers, an idle kernel's short waits use timers alone, never
`Atomics.waitAsync`, whose rare wake-up there left the kernel stopped. The
kernel is unmodified. The package is the fork's release `v0.3.0-261202-b033dc7.hermitbox.1`, and its
source, the kernel's included, is in that repository at the release's commit.
