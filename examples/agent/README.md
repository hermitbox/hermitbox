<!-- SPDX-License-Identifier: Apache-2.0 -->
# Your own agent

A chat with an AI agent that has its own sandbox and links to what it serves.

The agent runs commands, writes files and starts servers in a Hermitbox sandbox of its own. The page opens on one screen: what it is, a button, the command that does the same on your own
machine, and the limits. A click checks Turnstile and makes the agent and its sandbox, with the time
Hermitbox took. Each message is answered in the open: every command the agent runs, every file it
writes and every server it starts shows as a line, with what came back. A server gets a public URL
from the host, kept in a bar above the chat. Between messages the sandbox sleeps; the next message,
or a visit to one of its links, wakes it with its files and its servers, and the page says how long
the wake took. To build it step by step, see
[Get your own agent](../../docs/showcases/get-your-own-agent.md).

## How it works

```
browser ──HTTPS/WebSocket──▶ Cloudflare Worker ──▶ one Durable Object per agent ──HTTPS──▶ Hermitbox host
                                     │                    │                                  │
                                     └── Turnstile        ├── Workers AI (the model)          └── the URL of each server
                                                          └── one Durable Object for the limits
```

- **The Worker** (`src/worker.ts`) serves the page from `public/`, checks Turnstile before it makes
  an agent, and passes each agent's socket to its Durable Object.
- **An agent** (`src/session.ts`) is a Durable Object. It makes the sandbox, keeps the conversation
  and a log of everything shown on the page, and answers a message with Workers AI's
  `@cf/zai-org/glm-4.7-flash` through the AI SDK, a few tool calls at a time. Before an answer it
  wakes the sandbox if it is asleep and reports the time the wake took.
- **The sandbox** (`src/computer.ts`) is made with the SDK: Debian with Python 3.12, NumPy, pandas
  and Matplotlib, `network: 'none'`, half a gigabyte of memory, CPU and process limits it
  `require`s, an `idle` of 30 s after which Hermitbox puts it to sleep, and a `ttl` that ends with
  the agent. Files the agent writes live under `/data`, which a sleep keeps.
- **The tools** (`src/tools.ts`) are the SDK's own file tools (`hermitboxTools` from
  `hermitbox/ai`: read, write, list) and two of this example's: `sandbox_shell` runs a command in
  `/data` for at most 30 s, and `sandbox_serve` starts a server and gives its port a URL with the
  SDK's `process.expose(port)`, which waits until the server answers; when the server's root is a
  folder listing, the URL it returns is the page the listing leads to. A sleeping sandbox's processes
  stop, so `sandbox_serve` writes each server down under `/data/.agent/services`, and the sandbox's
  entrypoint starts them again on every wake: a link the agent gave works after a sleep, and the
  host's edge wakes the sandbox for it.
- **The limits** (`src/gate.ts`, `src/limits.ts`) are one Durable Object every agent asks: agents
  alive at once, agents one address holds, agents made in an hour, and the model calls and tokens
  the demo spends in a day. Sandboxes awake at once have their own cap, checked before a wake; a
  message that would pass it is told so and changes nothing. A host that has no room left, when
  other work shares it, is said the same way.
- **The Hermitbox key** is a secret of the Worker. The page sees the agent's events and its
  servers' URLs, never the key.

An agent is deleted with its sandbox a day after it was last opened, or two days after it was
made, whichever comes first.

## Run it

```sh
bun install
cp .dev.vars.example .dev.vars   # your Hermitbox's API URL and key, and Turnstile's test keys
bun run dev                      # http://localhost:8787
```

`wrangler dev` reaches Workers AI on your Cloudflare account, so sign in first (`bunx wrangler
login`). The sandboxes run on the Hermitbox in `.dev.vars`; a laptop's own Hermitbox has no public
address, so the links it gives work only on that machine.

To host it, you need Hermitbox on a Linux server with a public hostname and the server preset
([Hermitbox on a server](../../docs/hosting/server.md)), and a Cloudflare account:

1. Install Hermitbox on the server, as root, and keep the API URL and key it prints:

   ```sh
   curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=agents-api.example.com sh
   ```

2. Make a Turnstile widget for the page's hostname in the Cloudflare dashboard.

3. In `wrangler.toml`, put the page's hostname in `routes`, and the host's API URL and the
   Turnstile site key under `[vars]`. Then give the Worker its secrets and deploy:

   ```sh
   bunx wrangler secret put HERMITBOX_API_KEY
   bunx wrangler secret put TURNSTILE_SECRET
   bun run deploy
   ```

| Variable               | Default | What it limits                                             |
| ---------------------- | ------- | ---------------------------------------------------------- |
| `AGENT_AWAKE`          | 3       | Agents' sandboxes awake at once, each one unit of the host |
| `AGENT_LIVE_AGENTS`    | 40      | Agents alive at once, asleep or awake                      |
| `AGENT_ADDRESS_AGENTS` | 2       | Agents one address holds at once                           |
| `AGENT_MAX_AGE_DAYS`   | 2       | Days an agent lasts from when it was made                  |

The rest are in `src/limits.ts`: 20 messages an agent, 8 tool calls a message, 30 s a command,
256 MB of files, and the model calls and tokens a day.

## Limits worth knowing

- Hermitbox reserves memory in units of 512 MB and 250 ms of CPU. An awake agent is one unit; an
  asleep one holds its disk and no memory, so `AGENT_LIVE_AGENTS` can be far above `AGENT_AWAKE`.
- The sandbox has no internet. The agent can't install packages; it has what the image has. A page
  it serves may load scripts from a CDN, since that runs in your browser.
- The host doesn't hold a sandbox to a disk size, so the demo counts the agent's files (`/data`,
  `/tmp`, `/var/tmp`) itself: a guard beside every command and server stops it within a couple of
  seconds of passing 256 MB, and an answer that leaves more, or files that can't be counted, ends
  the agent.
- A link to a server is the host's own URL for the port. Anyone with the link can open it while
  the agent lives.
