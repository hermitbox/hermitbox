---
title: Rewind and fork a Linux machine
description: A Linux machine in the browser that you can snapshot, rewind to any snapshot, fork into a second machine beside it, and put to sleep until your next key.
agent: >-
  Rebuild Hermitbox's linux example for me, following
  https://docs.hermitbox.dev/showcases/rewind-and-fork-a-linux-machine/. Check first that I have
  Bun, a Cloudflare account and a Linux server with a public address and a hostname pointing at it,
  ask me for the hostname the page and its Turnstile widget are for, and never print the Hermitbox
  API key or the Turnstile secret key: put each in with wrangler secret put.
---

# Rewind and fork a Linux machine

The quickest way to get the code is the CLI: `hermitbox example linux` writes it into `./linux`, a
project of its own, and prints the commands that run it.

Try it: [linux.hermitbox.dev](https://linux.hermitbox.dev). Click **start my machine** and you get
a shell in a Hermitbox sandbox, with a timeline beside it. Write a file, **snapshot**, delete the
file, and **rewind** to the snapshot: the file is back. **Fork** the snapshot and a second machine
opens beside the first, from the same files; change one and the other stays as it was. Close the
tab and your machines go to sleep; your next key wakes them, and the timeline shows how long it
took.

```console
12:15:13  machine 1 started                        1.23 s
12:15:16  snapshot 1                                1.43 s   rewind  fork
12:15:19  machine 1 back to snapshot 1              1.76 s
12:15:23  machine 2 forked from snapshot 1          2.28 s
12:15:26  machine 1 asleep, files kept             753 ms
12:15:33  machine 1 woke on a key                   1.94 s
```

## Who needs this

- **An AI agent that tries things.** Snapshot before a risky step, rewind when it breaks, and fork
  to try two fixes side by side. The page does with buttons what an agent does with the same API.
- **Teaching or debugging on a machine you can't break.** A student or a support engineer
  snapshots, experiments, and goes back, with no reinstall.
- **A product whose users need their own machine for days, not minutes.** A machine that nobody
  types into sleeps and holds no memory, so a host keeps many more than it runs.

Nothing here is emulated: each machine is a sandbox on a Hermitbox host, and each button is one call
to Hermitbox's public API.

## How it works

```
browser ──HTTPS/WebSocket──▶ Cloudflare Worker ──▶ one Durable Object per visitor ──HTTPS/WebSocket──▶ Hermitbox host
```

| Part | What it is |
| --- | --- |
| The Worker | Serves the page, gives each visitor a session named by a cookie, and checks Turnstile before the session makes its first machine |
| A visitor's session | A Durable Object that holds the visitor's machines, snapshots and timeline, calls Hermitbox's public API for each button, and carries each terminal between the page and the sandbox |
| The cap | One Durable Object every session asks before a machine wakes or is made. Only awake machines count; when the cap is full, the page says so and your machine waits asleep |
| The Hermitbox host | A Linux server you run, installed with the server preset. Its API key is a secret of the Worker and never reaches the browser |

Each button is one call:

| Button | Hermitbox's API |
| --- | --- |
| snapshot | `POST /v1/sandboxes/{id}/snapshots`. A snapshot keeps the machine's files under `/data`, its home; a running sandbox restarts for it |
| rewind | `POST /v1/snapshots/{id}/sandboxes`: a new sandbox from the snapshot, put where the machine was |
| fork | The same call, with the new sandbox put beside machine 1 |
| sleep | `POST /v1/sandboxes/{id}/sleep`; the next key calls `POST /v1/sandboxes/{id}/wake` and then opens the terminal |

Deleting a sandbox deletes its snapshots. So when a rewind replaces a machine, the old sandbox is
stopped and kept while the timeline still lists a snapshot of it, and deleted when none is listed.
Before a sleep or a snapshot, the session hangs up the terminal's shell: an open shell would hold
the stop until its grace period ends.

Each sandbox has no network at all, and CPU, memory and process limits that it requires: a host
that can't enforce them refuses instead of making a weaker sandbox. Its `ttl` ends when the
visitor's week does, so Hermitbox deletes it even if the Worker never does.

The code is [examples/linux](https://github.com/hermitbox/hermitbox/tree/main/examples/linux):
`src/worker.ts` is the Worker, `src/session.ts` the session, `src/timeline.ts` what a visitor holds,
`src/capacity.ts` and `src/limits.ts` the cap, `public/app.js` the page.

## Build it on your own server

You need [Bun](https://bun.sh), a Cloudflare account, and a Linux server with a public address and
a hostname whose DNS A record points at it.

1. Get the code and try it locally against a Hermitbox you already run:

   ```sh
   hermitbox example linux
   cd linux
   bun install
   cp .dev.vars.example .dev.vars   # your Hermitbox's API URL and key, and Turnstile's test keys
   bun run dev                      # http://localhost:8787
   ```

2. Install Hermitbox on the server, as root, with the server preset. It prints the API URL and a
   key:

   ```sh
   curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=linux-api.example.com sh
   ```

3. Make a Turnstile widget for your page's hostname in the Cloudflare dashboard.

4. In `wrangler.toml`, put your hostname in `routes`, and your API URL and the widget's site key
   under `[vars]`. Then give the Worker its secrets and deploy it:

   ```sh
   bunx wrangler@4.160.0 secret put HERMITBOX_API_KEY
   bunx wrangler@4.160.0 secret put TURNSTILE_SECRET
   bun run deploy
   ```

## Limits

Each limit is a Worker variable, and the default in `src/limits.ts` holds without one.

| Variable | Default | What it limits |
| --- | --- | --- |
| `LINUX_RUNNING` | 4 | Machines awake at once, every visitor together |
| `LINUX_STARTS_PER_HOUR` | 3 | First machines one address may start in an hour |
| `LINUX_SNAPSHOTS` | 6 | Snapshots a visitor keeps; the oldest goes when one more is taken |
| `LINUX_IDLE_S` | 300 | Seconds without a key before a machine sleeps |
| `LINUX_AWAY_S` | 60 | Seconds after the last page closes before its machines sleep |
| `LINUX_KEEP_S` | 86400 | Seconds the machines are kept after the last visit, a day at most |
| `LINUX_MAX_AGE_S` | 604800 | Seconds the machines are kept at most, a week at most |
| `LINUX_MEMORY_MB` | 256 | Memory per machine |

Hermitbox reserves an awake sandbox's memory in units, 512 MB by default; a machine here is one
unit, and a sleeping one holds none. A machine with its shell open uses about 5 MB of that. A
snapshot keeps files, not running programs: after a snapshot, a rewind or a wake from files, the
shell starts again with the files as they were. On a host that announces memory sleep, a sleeping
machine keeps its memory too, and the timeline then says "memory kept".

## What it costs

Cloudflare bills the Worker and the Durable Objects on your account, at
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/); Turnstile is free.
The machines run on your own server: an awake one holds a unit of memory, and a sleeping one holds
its files and no CPU. Hermitbox adds nothing.
