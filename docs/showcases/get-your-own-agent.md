---
title: Get your own AI agent with a Linux on Cloudflare
description: Give each user of an AI chat app their own agent with a Linux machine of its own, in a Cloudflare Durable Object, that sleeps between turns and costs nothing while idle.
agent: >-
  Rebuild Hermitbox's agent example in my own Cloudflare account, following
  https://docs.hermitbox.dev/showcases/get-your-own-agent/. Check first that I have Bun and that my
  account is on the Workers paid plan with Workers AI, ask me for the hostname the Turnstile widget is
  for, and never print the Turnstile secret key: put it in with wrangler secret put.
---

# Get your own AI agent with a Linux on Cloudflare

The quickest way to get the code is the CLI: `hermitbox example agent` writes it into `./agent`, a
project of its own, and prints the commands that run it.

Try it: [the agent demo](https://agent.hermitbox.dev). Click **get my agent**,
ask it to write a file and start something in the background, wait a few seconds, then ask again:
its Linux slept in between and came back with the file and the process.

## Who needs this

- **An AI chat app whose assistant runs code.** Each user's assistant gets a machine of its own to
  write files and run commands in, kept between their messages, and separate from every other
  user's.
- **Agents that work over hours, not seconds.** A user comes back after lunch and the agent's
  working directory, and the program it started, are where they were.
- **One machine per conversation, for many users.** Most of the time nobody is typing, and a
  sleeping machine is only rows in a database, so you can give one to everyone.

## How it works

Each agent is one [Durable Object](https://developers.cloudflare.com/durable-objects/), a small
server Cloudflare runs on demand with its own SQLite database, written with the
[Agents SDK](https://developers.cloudflare.com/agents/). The same object holds the conversation and
a Linux machine ([unkernel](https://github.com/pithings/unkernel), Linux built for WebAssembly).

| Part | What it is |
| --- | --- |
| The Worker | Serves the page, checks Turnstile, makes an agent on the click, and passes the chat's WebSocket to it |
| The agent | One Durable Object per visitor: the conversation, the model calls (Workers AI) and the tools |
| The tools | Hermitbox's sandbox tool names and shapes (`sandbox_run`, `sandbox_read`, `sandbox_write`, `sandbox_snapshot`, `sandbox_sleep`, `sandbox_wake`), run on that Linux |
| Sleep | 5 seconds after the last tool call, the Linux's memory goes into the object's database and the kernel stops |
| Wake | The next tool call restores it: files, memory and running processes as they were |
| Fork | `POST /api/agents/<id>/fork` makes a new agent with the conversation and a copy of the Linux from one instant |

The code is [examples/agent](https://github.com/hermitbox/hermitbox/tree/main/examples/agent):
`src/agent.ts` is the agent, `src/tools.ts` its tools, `src/linux/` the machine.

## Build it in your account

You need [Bun](https://bun.sh) and a Cloudflare account on the Workers paid plan (Durable Objects
with SQLite, and Workers AI).

1. Get the code and try it locally (Workers AI runs on your account even in `wrangler dev`):

   ```sh
   hermitbox example agent
   cd agent
   bun install
   cp .dev.vars.example .dev.vars   # Turnstile's test keys, which always pass
   bunx wrangler dev                # http://localhost:8787
   ```

   `hermitbox example` comes with Hermitbox. On a Linux machine without it, install it first:

   ```sh
   curl -fsSL https://hbx.sh | sh
   export PATH="$HOME/.local/bin:$PATH"
   hermitbox example agent
   ```

   Elsewhere, `git clone https://github.com/hermitbox/hermitbox` and work in
   `hermitbox/examples/agent`.

2. In `wrangler.toml`, put your own hostname in `routes` in place of `agent.hermitbox.dev`, or set
   `workers_dev = true` and remove `routes` to use your `workers.dev` address.
3. In the Cloudflare dashboard, make a Turnstile widget for that hostname and put its site key in
   `wrangler.toml` as `TURNSTILE_SITE_KEY`.
4. Deploy, then give the Worker the widget's secret key, and, if you like, your own bounds:

   ```sh
   bunx wrangler deploy
   bunx wrangler secret put TURNSTILE_SECRET
   bunx wrangler secret put AGENT_LIVE_AGENTS      # optional, each a whole number
   bunx wrangler secret put AGENT_ADDRESS_AGENTS
   bunx wrangler secret put AGENT_MAX_AGE_DAYS
   ```

5. Open your hostname and click **get my agent**.

## Limits and cost

Every limit is in `src/limits.ts`; the maximum age and the counts of live agents are the Worker's
secrets, with small defaults without them:

| Limit | Value |
| --- | --- |
| The agent's Linux | 64 MiB of memory, 128 MiB of disk, one CPU, no network |
| An agent | 20 messages of at most 8 model calls each; deleted a day after its last use, and at its maximum age (`AGENT_MAX_AGE_DAYS`) however often it is used |
| Alive at once | At most `AGENT_LIVE_AGENTS` agents, and `AGENT_ADDRESS_AGENTS` from one address, forks included |
| The whole demo | A Turnstile check, caps on agents an hour and per address, and a daily budget of model calls and tokens |

It runs on the Workers paid plan. The model calls are Workers AI usage; an awake agent is Durable
Object duration and requests; a sleeping one only its stored rows. See Cloudflare's
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) and
[Workers AI](https://developers.cloudflare.com/workers-ai/platform/pricing/) pricing for the rates.

Agents of one class can share an isolate's 128 MB, so a machine waking beside others can get stuck;
the agent then ends its answer with an error saying so, and the next message restores it. The
example's README says what else is rough.

## On a machine you own

The same with Hermitbox and the AI SDK, with real isolation (a process, a container, gVisor or a
microVM) and any model:

```ts
import { Hermitbox } from 'hermitbox'
import { hermitboxTools } from 'hermitbox/ai'
import { generateText, stepCountIs } from 'ai'

const box = await new Hermitbox().sandbox()
const answer = await generateText({
  model,
  prompt: 'Make sh test.sh print PASS',
  tools: hermitboxTools(box, { commands: [['sh', 'test.sh']] }),
  stopWhen: stepCountIs(8),
})
await box.sleep() // between turns: compute stops, the files stay
```

The [TypeScript SDK's AI integrations](https://github.com/hermitbox/hermitbox/tree/main/sdk/typescript#ai-integrations)
cover the OpenAI, Anthropic, LangChain, Mastra and other adapters.
