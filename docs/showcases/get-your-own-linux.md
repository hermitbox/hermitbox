---
title: Get your own Linux computer
description: Give each visitor a Linux computer of their own that they keep across visits, with packages, files and served ports intact, asleep while they are away.
agent: >-
  Rebuild Hermitbox's box example for me, following
  https://docs.hermitbox.dev/showcases/get-your-own-linux/. Check first that I have Bun, a
  Cloudflare account and a Linux server with a public address and a hostname pointing at it, ask me
  for the hostname the Turnstile widget is for, and never print the Hermitbox API key or the
  Turnstile secret key: put each in with wrangler secret put.
---

# Get your own Linux computer

The quickest way to get the code is the CLI: `hermitbox example box` writes it into `./box`, a
project of its own, and prints the commands that run it.

Try it: [box.hermitbox.dev](https://box.hermitbox.dev). Click **get my computer** and you have a
terminal on a Linux computer of your own. Install something, write a page, and serve it:

```console
you@box:~$ pip install cowsay
you@box:~$ mkdir site && echo hello > site/index.html && cd site
you@box:~/site$ hermitbox serve 8000 python3 -m http.server 8000
[  OK  ] Port 8000: https://…/sandboxes/…/ports/8000   (1.48 s)
```

Close the tab. A minute later the computer sleeps. Come back in an hour, from the same browser, and
it wakes as you left it: `cowsay` is still installed, the page is still in `~/site`, and the server
is running again. The page says how long it slept and how long the wake took. The URL works while
you are away too: a request to it wakes the computer and gets the page.

## Who needs this

- **A place to keep trying something.** A visitor installs your tool, configures it, leaves, and
  comes back to it the next day without setting it up again.
- **Serving from a sandbox.** A demo, a webhook receiver or a small API runs at a URL you can send
  someone, on a computer that costs no CPU while nobody calls it.
- **Showing what an AI agent's computer is like.** An agent with Hermitbox on your own machine gets
  the same: a computer that keeps its work between tasks, sleeps between them, and serves what it
  builds.

## How it differs from the playground

Both give a visitor a real Hermitbox sandbox with a terminal in the page. They show different
things:

| | [Your own sandbox](get-your-own-sandbox.md) (`examples/play`) | Your own Linux computer (`examples/box`) |
| --- | --- | --- |
| What it shows | Hermitbox's verbs: sleep, wake, snapshot, fork, isolation tiers | One computer kept across visits, and serving from it |
| Lasts | Fifteen minutes, then deleted | A day after your last visit, a week at most |
| Network | None | Package registries and Git hosting |
| Ports | None | Up to three, each at its own URL that wakes the computer |
| When you leave | Deleted a few minutes later | Asleep a minute later, its files kept |

## How it works

```
browser ──HTTPS/WebSocket──▶ Cloudflare Worker ──▶ one Durable Object per computer ──HTTPS/WebSocket──▶ Hermitbox host
browser, at a served URL ───────────────────────────────────────────────────────────▶ the host's edge
```

| Part | What it is |
| --- | --- |
| The Worker | Serves the page, names each visitor's computer with a cookie, accepts calls from its own page only, and checks Turnstile before it makes a computer |
| A computer | A Durable Object that holds the sandbox's id and the ports it serves, makes and wakes the sandbox through Hermitbox's public API, carries the terminal, and puts the sandbox to sleep a minute after the last page closes |
| Serving | The SDK: the command is saved under `/data`, started with `box.spawn`, and given a URL with `process.expose(port)`, which waits for the port to answer or refuses with what the command printed |
| Inside the computer | The image's own Debian, Node, Python and Git, run as an ordinary user. The entrypoint starts every saved server on each boot, which is how a URL answers after a wake. `hermitbox` is a shell function the page catches |
| The limits | One Durable Object every computer asks before it is made or woken: computers awake at once, computers kept, and new computers per address an hour. A visitor who arrives when every place is taken is told so, and the page opens their computer when one frees |
| The Hermitbox host | A Linux server you run, installed with the server preset. Its API key is a secret of the Worker and never reaches the browser |

Each computer has CPU, memory and process limits that it requires (a host that can't enforce them
refuses instead of making a weaker computer), egress to package registries and Git hosting only,
and a `ttl` at the end of its week, so Hermitbox deletes it even if the Worker never does. Only
`/data` is kept: the home folder, installed programs and saved servers live there, and everything
else starts fresh on each boot.

The code is [examples/box](https://github.com/hermitbox/hermitbox/tree/main/examples/box):
`src/worker.ts` is the Worker, `src/computer.ts` a computer, `src/serve.ts` serving,
`src/inside.ts` what runs inside, `src/capacity.ts` and `src/limits.ts` the limits, and
`public/box.js` the page.

The heart of it, with the SDK:

```ts
import { Hermitbox } from 'hermitbox'

const hermitbox = new Hermitbox({ url: HERMITBOX_API_URL, key: HERMITBOX_API_KEY })
const box = hermitbox.sandbox(id, { wake: false })
await box.write('.box/serve/8000', 'cd /data/home/site || exit 1\npython3 -m http.server 8000\n')
const server = await box.spawn('sh /data/.box/serve/8000')
const url = await server.expose(8000)
```

## Build it on your own server

You need [Bun](https://bun.sh), a Cloudflare account, and a Linux server with a public address and
a hostname whose DNS A record points at it.

1. Install Hermitbox on the server as root, with the hostname its API will answer on
   ([Hermitbox on a server](../hosting/server.md) has the details). The server preset gives the
   container tier and the public address served URLs need. Keep the API URL and project key it
   prints:

   ```sh
   curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=<api host> sh
   hermitbox doctor
   ```

2. Get the code and try it locally against that server:

   ```sh
   hermitbox example box
   cd box
   cp .dev.vars.example .dev.vars   # the API URL and key
   bun install
   bun run dev
   ```

3. In `wrangler.toml`, put your hostname in `routes` and your server's API URL in
   `HERMITBOX_API_URL`. Make a Turnstile widget for the hostname, put its site key in
   `TURNSTILE_SITE_KEY`, and give the Worker its secrets:

   ```sh
   bunx wrangler secret put HERMITBOX_API_KEY
   bunx wrangler secret put TURNSTILE_SECRET
   bun run deploy
   ```

## Limits

Each limit is a Worker variable, and the default in `src/limits.ts` holds without one.

| Variable | Default | What it limits |
| --- | --- | --- |
| `BOX_AWAKE` | 4 | Computers awake at once with a page open |
| `BOX_KEPT` | 40 | Computers kept, awake or asleep |
| `BOX_PER_HOUR` | 3 | New computers from one address in an hour |
| `BOX_KEEP_S` | 86400 | Seconds a computer is kept after its last visit, a day at most |
| `BOX_MAX_AGE_S` | 604800 | Seconds a computer is kept from when it was made, a week at most |
| `BOX_LEAVE_S` | 60 | Seconds after the last page closes before the computer sleeps |
| `BOX_IDLE_S` | 900 | Seconds without use before Hermitbox puts a computer woken by its URL to sleep |
| `BOX_PORTS` | 3 | Ports one computer may serve |
| `BOX_MEMORY_MB` | 256 | Each computer's memory |
| `BOX_CPU_MILLIS` | 250 | Each computer's CPU, in thousandths of a core |

A computer's memory limit is one sandbox unit on a host whose units are 256 MiB. A computer at a
shell with a small server running uses about 15 to 70 MiB of it, so `BOX_AWAKE` computers awake at
their limit fit beside the host's other sandboxes. Asleep, a computer uses disk only. Disk is not
capped per computer; `BOX_KEPT` bounds how many there are.

## What it costs

Cloudflare bills the Worker and the Durable Objects on your account, at
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/). The computers run
on your own server; one that sleeps holds its disk and no CPU or memory. Hermitbox adds nothing.
