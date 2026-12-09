---
title: Get your own agent
description: A page where someone chats with an AI agent that has its own Hermitbox sandbox, runs commands and starts servers there, and hands back a link to what it serves, asleep between messages.
agent: >-
  Read https://docs.hermitbox.dev/showcases/get-your-own-agent/ and set up the agent example from
  hermitbox/hermitbox's examples/agent (`hermitbox example agent`) in my Cloudflare account, against
  my Hermitbox host. Ask me for the hostname to use, and put the Hermitbox key and the Turnstile
  secret in Worker secrets with wrangler, never in a file. Give me the address when it answers.
---

# Get your own agent

The quickest way to get the code is the CLI: `hermitbox example agent` writes it into `./agent`, a
project of its own, and prints the commands that run it.

Try it: [agent.hermitbox.dev](https://agent.hermitbox.dev). Click **get my agent**, then ask it to
make a web page. It writes the files, starts a server and gives you the link, and every command it
runs shows on the page as it runs. Leave for a minute: the sandbox goes to sleep. Send another
message, or open the link, and it wakes with its files and its server, and the page says how long
the wake took.

## Who needs this

- **A product with an agent that does things, not only says them.** The agent needs a computer of
  its own to run what it wrote, and nobody wants that code on the server that runs the product or
  next to another user's.
- **An assistant that keeps its work between conversations.** A sandbox that sleeps keeps its files
  and costs no memory while the person is away; the next message picks up where the last one ended.
- **Anyone showing what their agent makes.** A server the agent starts gets a public URL from the
  host, so the person sees the result running, not a description of it.

## How it works

| Part | Where |
| --- | --- |
| The page | A Cloudflare Worker serves it and checks Turnstile before it makes an agent. |
| Each agent | A Durable Object: the conversation, a log of what the page shows, and the sandbox's id. It answers a message with Workers AI's `@cf/zai-org/glm-4.7-flash` through the AI SDK. |
| The limits | One more Durable Object: agents alive at once and per address, sandboxes awake at once, and the model calls a day. |
| The agent's computer | A container sandbox on your Hermitbox host, made with the SDK: Debian with Python, 512 MB, no network, labelled `agent.demo=agent`. |
| A link the agent gives | The host's own URL for the port, from `process.expose(port)`. |

The agent's tools are the SDK's file tools and two of the example's own:

```ts
import { hermitboxTools } from 'hermitbox/ai'

const tools = {
  ...hermitboxTools(box, { allow: ['sandbox_read', 'sandbox_write', 'sandbox_list_files'] }),
  sandbox_shell, // any command in /data, for 30 s at most
  sandbox_serve, // starts a server and returns its URL
}
```

`sandbox_serve` starts the server with `box.spawn` and waits for it to answer before it gives the
port a URL:

```ts
const server = await box.spawn(['sh', '.agent/services/8000.sh'])
const url = await server.expose(8000, { timeout: 20 }) // fails at once if the server exits
```

The sandbox is made with `idle: 30`: once 30 s pass with no command and no visit, Hermitbox puts it
to sleep at its next check, about a minute after the last use on the demo's host. A sleep stops its
processes and keeps `/data`. That is why `sandbox_serve` writes each
server's command into a script under `/data/.agent/services`: the sandbox's entrypoint runs every
script there when it starts, so after a wake the server is back on its port. A visit to the link
wakes the sandbox at the host's edge; a message wakes it through the API before the model is
called. On the demo's host a wake took 0.8 to 1.9 s for a message and about 3 s for a link, the
server's own start included.

## Build it

You need a Cloudflare account (Workers AI, Durable Objects) and Hermitbox on a Linux server the
Worker can reach.

1. Install Hermitbox on the server as root, with the hostname its API will answer on
   ([Hermitbox on a server](../hosting/server.md) has the details). Keep the API URL and project key
   it prints:

   ```sh
   curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=<api host> sh
   hermitbox doctor
   ```

2. Get the example on your own machine:

   ```sh
   hermitbox example agent
   cd agent
   bun install
   ```

3. In `wrangler.toml`, put your page's hostname in `routes`, your host's API URL in
   `HERMITBOX_API_URL`, and the site key of a Turnstile widget for that hostname in
   `TURNSTILE_SITE_KEY`. Give the Worker its secrets and deploy:

   ```sh
   bunx wrangler secret put HERMITBOX_API_KEY
   bunx wrangler secret put TURNSTILE_SECRET
   bun run deploy
   ```

To try it first on your own machine, copy `.dev.vars.example` to `.dev.vars`, fill in the API URL
and key, and run `bun run dev`; the page answers at `http://localhost:8787`.

## Limits

| Variable | Default | What it limits |
| --- | --- | --- |
| `AGENT_AWAKE` | 3 | Agents' sandboxes awake at once; a message past it is told to wait and changes nothing |
| `AGENT_LIVE_AGENTS` | 40 | Agents alive at once, asleep or awake |
| `AGENT_ADDRESS_AGENTS` | 2 | Agents one address holds at once |
| `AGENT_MAX_AGE_DAYS` | 2 | Days an agent lasts from when it was made |

An agent also ends a day after it was last opened. It answers 20 messages, each with at most 8 tool
calls; a command runs for 30 s at most, and its files may take 256 MB. The rest are in
`src/limits.ts`.

Hermitbox reserves memory in units of 512 MB and 250 ms of CPU. An awake agent takes one unit; an
asleep one keeps its disk and takes none, so a host holds far more agents than it runs at once.

## What it costs

Cloudflare bills the Worker, the Durable Objects and Workers AI on your account, at
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and
[Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/); the model
calls and tokens a day in `src/limits.ts` bound the last. The sandboxes run on your own server.
