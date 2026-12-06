# A Linux machine behind one MCP URL

One URL you add to any agent that speaks MCP. When the agent first
connects, you approve it in your browser, and it gets its own Linux machine
inside one Cloudflare Durable Object. It can run commands, read and write
files, snapshot the machine, rewind it and fork it. The machine sleeps into
the object's SQLite when no tool uses it, and the next tool call wakes it with
its files, memory and running processes.

## Add it

The demo's URL is `https://hermitbox-mcp.cloudflare-c49.workers.dev/mcp`. Its
page has one-click installs and a prompt to hand your agent. In Claude Code:

```sh
claude mcp add --transport http hermitbox https://hermitbox-mcp.cloudflare-c49.workers.dev/mcp
```

Any client with an MCP config file:

```json
{ "mcpServers": { "hermitbox": { "url": "https://hermitbox-mcp.cloudflare-c49.workers.dev/mcp" } } }
```

## How it works

| The piece | Where it lives |
| --- | --- |
| Sign-in | `src/worker.ts` and `src/authorize.ts`: [Cloudflare's OAuth provider](https://github.com/cloudflare/workers-oauth-provider) serves discovery, client registration and tokens. `/authorize` is the page that says which client is asking and where the sign-in goes back to, takes a Turnstile check, and on approval makes the sign-in's first machine. The token carries the sign-in's id and machine. |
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
runs its kernel at most 10 minutes in all (sleeping doesn't count). A sign-in
has at most 4 machines, forks included. Everything is deleted an hour after
the sign-in, and its tokens expire then too. The demo takes 40 sign-ins an
hour, 5 per address (`src/limits.ts`). It runs no model: the agent is yours.

What is rough:

- No JIT: guest programs run on unkernel's interpreter. A shell is quick;
  CPU-heavy programs are slow.
- No network in the guest.
- A fork keeps its parent's host name, because its memory is the parent's.
- This machine's isolation is WebAssembly's inside a V8 isolate. A
  microVM, gVisor or a container is a Hermitbox node's.

## Run it yourself

You need [Bun](https://bun.sh) and a Cloudflare account on the Workers paid
plan (Durable Objects with SQLite).

```sh
cd examples/mcp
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

- `src/worker.ts`: OAuth around `/mcp`, the sign-in page and the page.
- `src/authorize.ts`: the sign-in page.
- `src/server.ts`: the MCP server and its tools; forks.
- `src/machine.ts`: one machine's Durable Object.
- `src/gate.ts`: the caps on sign-ins and machines, and which machines each sign-in owns.
- `src/linux/`: the Linux machine, its disk, snapshots and rewind points.
- `src/limits.ts`: every limit in one place.
- `public/`: the page.

unkernel is `MIT AND GPL-2.0-only`: its SDK is MIT, its Linux kernel GPL-2.0.
This example runs the kernel unmodified, as published on npm; its source is
the unkernel repository.
