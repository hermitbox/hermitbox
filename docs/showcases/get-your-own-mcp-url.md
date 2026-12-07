---
title: Get your own MCP URL with a Linux behind it on Cloudflare
description: Give each of your users an MCP URL of their own, backed by a Linux machine in a Cloudflare Durable Object, that their own agent (Claude, Cursor, VS Code) drives and that sleeps when unused.
agent: >-
  Rebuild Hermitbox's MCP example in my own Cloudflare account, following
  https://docs.hermitbox.dev/showcases/get-your-own-mcp-url/. Check first that I have Bun and that
  my account is on the Workers paid plan, ask me for the hostname the Turnstile widget is for, and
  never print the Turnstile secret key or a personal MCP URL: put secrets in with wrangler secret put.
---

# Get your own MCP URL with a Linux behind it on Cloudflare

The quickest way to get the code is the CLI: `hermitbox example mcp` writes it into `./mcp`, a
project of its own, and prints the commands that run it.

Try it: [the MCP demo](https://mcp.hermitbox.dev). Click **get my MCP URL**,
add it to Claude Code, Cursor or VS Code, and ask your agent to run something there.

## Who needs this

- **A product whose users bring their own agent.** Each user gets a URL to paste into Claude,
  Cursor or VS Code, and their agent gets a workspace on your service, separate from every other
  user's, without your app running a model at all.
- **Coding workspaces for agents.** An agent can install things, run tests and keep files there
  between sessions, and snapshot or fork the machine before trying something risky.
- **Many users, mostly idle.** A machine nobody's agent is using sleeps into its database, so you
  can give one to everyone.

## How it works

Each URL is backed by one [Durable Object](https://developers.cloudflare.com/durable-objects/), a
small server Cloudflare runs on demand with its own SQLite database, with a Linux machine inside it
([unkernel](https://github.com/pithings/unkernel), Linux built for WebAssembly).

| Part | What it is |
| --- | --- |
| The Worker | Serves the page and, on the click and a Turnstile check, makes a machine and its URL |
| Your URL | `/u/<secret>/mcp`: the path carries a 32-byte secret. The Worker keeps only its SHA-256 and logs no request URLs |
| The MCP server | Built for each request with the [Agents SDK](https://developers.cloudflare.com/agents/)'s stateless handler; everything that lasts is in the machine |
| The tools | Hermitbox's sandbox tools: `sandbox_run`, `sandbox_read`, `sandbox_write`, `sandbox_snapshot`, `sandbox_rewind`, `sandbox_fork`, `sandbox_sleep`, `sandbox_wake`, `sandbox_list` |
| Sleep and wake | 20 seconds after the last tool call the machine's memory goes into its database; the next call restores it, processes and all |
| OAuth | Clients that sign in can use the shared `/mcp` instead, with [workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider) and an approval page |

The code is [examples/mcp](https://github.com/hermitbox/hermitbox/tree/main/examples/mcp): `src/urls.ts`
makes a URL, `src/server.ts` is the MCP server, `src/machine.ts` the machine.

## Build it in your account

You need [Bun](https://bun.sh) and a Cloudflare account on the Workers paid plan (Durable Objects
with SQLite, and KV for the OAuth URL).

1. Get the code and try it locally:

   ```sh
   hermitbox example mcp
   cd mcp
   bun install
   cp .dev.vars.example .dev.vars   # Turnstile's test keys, and the local URL
   bunx wrangler dev                # http://localhost:8787
   ```

   `hermitbox example` comes with Hermitbox. On a Linux machine without it, install it first:

   ```sh
   curl -fsSL https://hbx.sh | sh
   export PATH="$HOME/.local/bin:$PATH"
   hermitbox example mcp
   ```

   Elsewhere, `git clone https://github.com/hermitbox/hermitbox` and work in
   `hermitbox/examples/mcp`.

2. Make a KV namespace for the OAuth URL's grants and put its id in `wrangler.toml`:

   ```sh
   bunx wrangler kv namespace create OAUTH_KV
   ```

3. In `wrangler.toml`, put your own hostname in `routes` in place of `mcp.hermitbox.dev`, or set
   `workers_dev = true` and remove `routes` to use your `workers.dev` address, and put that host's
   `/mcp` address in `MCP_URL`.
4. In the Cloudflare dashboard, make a Turnstile widget for that hostname and put its site key in
   `wrangler.toml` as `TURNSTILE_SITE_KEY`.
5. Deploy, then give the Worker the widget's secret key, and, if you like, your own bounds:

   ```sh
   bunx wrangler deploy
   bunx wrangler secret put TURNSTILE_SECRET
   bunx wrangler secret put MCP_LIVE_MACHINES      # optional, each a whole number
   bunx wrangler secret put MCP_ADDRESS_MACHINES
   bunx wrangler secret put MCP_MAX_AGE_DAYS
   ```

6. Open your hostname, click **get my MCP URL**, and add it to your agent:

   ```sh
   claude mcp add --transport http hermitbox https://<your host>/u/<secret>/mcp
   ```

## Limits and cost

Every limit is in `src/limits.ts`; the maximum age and the counts of live machines are the Worker's
secrets, with small defaults without them:

| Limit | Value |
| --- | --- |
| A machine | 64 MiB of memory, 64 MiB of disk, one CPU, no network; 3 snapshots; 10 minutes of running kernel in all |
| A URL | At most 4 machines, forks included; everything, the URL included, deleted a day after its last use, and at its maximum age (`MCP_MAX_AGE_DAYS`) however often it is used |
| Alive at once | At most `MCP_LIVE_MACHINES` machines, and `MCP_ADDRESS_MACHINES` from one address, forks included |
| The whole demo | A Turnstile check, a cap on URLs an hour and per address |

It runs on the Workers paid plan and runs no model: the agent is your user's. An awake machine is
Durable Object duration and requests, a sleeping one only its stored rows, and the OAuth URL uses
KV. See Cloudflare's [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)
and [KV](https://developers.cloudflare.com/kv/platform/pricing/) pricing for the rates.

Anyone with a personal URL can use its machine, as with any URL that carries a key: give it only to
the user it is for, and keep its maximum age short.

## On a machine you own

With Hermitbox on a Linux machine you own, an agent gets sandboxes with real isolation (a process,
a container, gVisor or a microVM) over MCP:

```sh
curl -fsSL https://hbx.sh | sh
export PATH="$HOME/.local/bin:$PATH"

# Give Claude Code its sandboxes over MCP: the agent starts this command without
# your shell's PATH, so it gets the full path, /usr/local/bin or ~/.local/bin.
claude mcp add hermitbox -- "$(command -v hermitbox)" mcp
```

[Connect your agent](../get-started/agents.md) has the same for Cursor, VS Code, Codex and any MCP
client.
