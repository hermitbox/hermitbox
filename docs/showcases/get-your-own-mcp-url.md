---
title: Get your own MCP URL
description: An MCP URL per person, served by Hermitbox's own MCP server, with a sandbox behind it their agent drives and that sleeps between calls.
agent: >-
  Read https://docs.hermitbox.dev/showcases/get-your-own-mcp-url/ and set up the MCP URL example
  from hermitbox/hermitbox's examples/mcp in my Cloudflare account, against my Hermitbox host. Ask
  me for the hostname to use, and put the Hermitbox key and the Turnstile secret in Worker secrets
  with wrangler, never in a file. Then make a URL on the page and add it to yourself.
---

# Get your own MCP URL

An AI agent that writes code wants somewhere to run it: a shell, files that last, a port to show a
page on. Most agents can take that through MCP, but `hermitbox mcp` runs on the machine that has
Hermitbox, and the person with the agent may have no machine to give it. A URL is what every MCP
client takes, from Claude and Cursor to VS Code and the agents' own SDKs.

Here each person gets a URL of their own, `https://<host>/u/<secret>/mcp`. Behind it is Hermitbox's
own MCP server, the one `hermitbox mcp` runs, with a Hermitbox sandbox on your host that only that
URL reaches. The agent runs commands there, reads and writes its files, serves a port at a public
address, snapshots it and forks it. When no call has used it for a minute, Hermitbox puts it to
sleep: its memory and CPU go back to the host and its files stay. The next command wakes it, which
took about a second on the demo's host (1.3 s once its files had gone to the store), and the page shows each wake's time beside every call the
agent made.

[Try it first](https://mcp.hermitbox.dev): one click and a check that you are a person give you a
URL, with one-click installs for Cursor and VS Code, the Claude Code command and a config file
entry. Leave the page and come back: your URL, your sandbox and its calls are still there. A demo
URL ends a day after your agent's last call, and a week after it was made however often it is
used. The one you build below has the limits you give it.

```console
$ claude mcp add --transport http hermitbox https://mcp.hermitbox.dev/u/<secret>/mcp
$ claude "write a small page to index.html, serve it on port 8080 with Node and give me its link"
```

## What the agent gets

The agent sees Hermitbox's MCP tools ([MCP tools](../reference/mcp.md)) and, in the server's
instructions, the id of its sandbox. A sandbox runs Debian with Node.js 24, starts commands in its
data directory, `/data`, where files last, and has no internet.

- `sandbox_run` and `sandbox_start` run a command, or start one that keeps going, such as a server.
- `sandbox_read`, `sandbox_write` and `sandbox_list_files` work on its files, asleep or awake:
  Hermitbox serves a sleeping sandbox's files without waking it.
- `sandbox_expose` gives a port a public address while the sandbox is awake.
- `sandbox_snapshot` saves its files, and `sandbox_fork` starts a second sandbox from them. A URL
  holds two sandboxes at once.

Sleep ends the sandbox's processes. A server the agent started is gone after it, and its port
stops answering; the agent starts it again after the next wake.

## What runs where

| Part | Where |
| --- | --- |
| The page and the URLs | A Cloudflare Worker. It checks Turnstile, makes a URL with a 32-byte secret, and passes each request on that URL to the URL's own Durable Object. |
| Each URL | A Durable Object named by a digest of the secret. It serves Hermitbox's MCP server (`mcpServer` from the CLI) over Streamable HTTP, keeps a line for each call and each wake, sends them to the page over a WebSocket, and rests a sandbox after ten minutes asleep. |
| What a URL may do | The `fetch` the server's SDK client is given (`src/scope.ts`). It lets through only that URL's sandboxes and snapshots, makes new ones as the demo makes them, and refuses another image, the internet, more units, network and lifetime changes, and the project's usage. |
| The limits | One more Durable Object: URLs per address an hour and in all, URLs kept, and sandboxes awake at once. |
| The sandbox | A container sandbox on your Hermitbox host, made through the public API with `network: 'none'`, one unit, an `idle` timer and a `ttl`. |

The Worker holds the Hermitbox key. The page and the agent see sandbox ids, files, output and port
addresses, never the key.

## Build it

You need a Cloudflare account (the Workers Paid plan, for Durable Objects) and Hermitbox on a
Linux server the Worker can reach.

1. Install Hermitbox on the server as root, with the hostname its API will answer on
   ([Hermitbox on a server](../hosting/server.md) has the details). Keep the API URL and project key
   it prints:

   ```sh
   curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=<api host> sh
   hermitbox doctor
   ```

2. Get the example on your own machine:

   ```sh
   hermitbox example mcp
   cd mcp
   bun install
   ```

3. In `wrangler.toml`, put your hostname in `routes`, your host's API URL in `HERMITBOX_API_URL`,
   and the site key of a Turnstile widget for your hostname in `TURNSTILE_SITE_KEY`. Give the
   Worker its secrets and deploy:

   ```sh
   bunx wrangler secret put HERMITBOX_API_KEY
   bunx wrangler secret put TURNSTILE_SECRET
   bun run deploy
   ```

4. Open your hostname, click **get my URL**, and add the URL to your agent.

To try it first on your own machine, copy `.dev.vars.example` to `.dev.vars`, fill in the API URL
and key (Turnstile's test keys are there already), and run `bun run dev`.

## Limits

Each limit is a Worker variable or secret, and the default in `src/limits.ts` holds without one.

| Variable | Default | What it limits |
| --- | --- | --- |
| `MCP_AWAKE` | 2 | Sandboxes awake at once, every URL together; a wake past it is refused with the seconds until one sleeps |
| `MCP_SANDBOXES` | 2 | Sandboxes one URL holds at once, forks included |
| `MCP_PER_ADDRESS` | 5 | URLs one address gets in an hour |
| `MCP_HOURLY` | 40 | URLs everyone gets in an hour |
| `MCP_URLS` | 50 | URLs kept at once |
| `MCP_IDLE_S` | 60 | Seconds without a call before Hermitbox puts a sandbox to sleep |
| `MCP_REST_S` | 600 | Seconds asleep before a sandbox rests, its files in the host's store |
| `MCP_KEEP_S` | 86400 | Seconds a URL lasts after its last call, a day at most |
| `MCP_MAX_AGE_S` | 604800 | Seconds a URL lasts from when it was made, a week at most |

An awake sandbox holds one unit of the host, 512 MiB unless the host sets
`HERMITBOX_UNIT_MEMORY_MB`; a sleeping one holds its files and no memory. Set `MCP_AWAKE` to the
units your host can spare.

## What it costs

Cloudflare bills the Worker and the Durable Objects on your account, at
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/). The sandboxes run
on your own server; one that sleeps holds its disk and no CPU, and one that rests holds a snapshot
in the host's store. Hermitbox adds nothing.

The code is [examples/mcp](https://github.com/hermitbox/hermitbox/tree/main/examples/mcp).
