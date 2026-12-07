---
title: Get your own Linux on Cloudflare
description: Give each visitor a Linux terminal of their own, in a Cloudflare Durable Object, that sleeps into its own SQLite database and wakes on the next key.
agent: >-
  Rebuild Hermitbox's box example in my own Cloudflare account, following
  https://docs.hermitbox.dev/showcases/get-your-own-linux/. Check first that I have Bun and that my
  account is on the Workers paid plan, ask me for the hostname the Turnstile widget is for, and never
  print the Turnstile secret key: put it in with wrangler secret put.
---

# Get your own Linux on Cloudflare

The quickest way to get the code is the CLI: `hermitbox example box` writes it into `./box`, a
project of its own, and prints the commands that run it.

Try it: [box.hermitbox.dev](https://box.hermitbox.dev). Click **get my Linux**, type a command,
close the tab, come back: the machine is still yours, asleep where you left it.

## Who needs this

- **Docs and tutorials with a terminal.** Every reader gets a shell of their own to follow the
  steps in, without an account and without a server you keep running for them.
- **Teaching.** Each student gets a machine that is theirs for the lesson and is deleted after it
  (raise the per-address cap in `src/limits.ts` when a class shares one address).
- **Trying a command-line tool from a web page.** A visitor runs your CLI before installing it.

What makes it cheap enough to give one to everyone: a machine nobody is typing in sleeps. Its
memory goes into its database and nothing of it runs, so an idle visitor costs only stored rows.

## How it works

Each visitor's machine is one [Durable Object](https://developers.cloudflare.com/durable-objects/):
a small server Cloudflare runs on demand, with its own SQLite database. Inside it runs
[unkernel](https://github.com/pithings/unkernel), Linux built for WebAssembly.

| Part | What it is |
| --- | --- |
| The Worker | Serves the page, checks Turnstile, makes a machine on the click, and passes the terminal's WebSocket to it |
| The machine | One Durable Object per visitor; its id is in the page's address, so coming back finds it |
| The disk | 4 KiB blocks stored as rows in the object's SQLite database |
| Sleep | 20 seconds after the last key, the kernel's memory is written into the same database and the kernel stops; Cloudflare can then evict the object |
| Wake | The next key starts the object again; it reads the snapshot back and the shell answers where it stopped |

The code is [examples/box](https://github.com/hermitbox/hermitbox/tree/main/examples/box): `src/box.ts`
is the Durable Object, `src/disk.ts` the disk, `src/snapshot.ts` the sleep.

## Build it in your account

You need [Bun](https://bun.sh) and a Cloudflare account on the Workers paid plan (Durable Objects
with SQLite).

1. Get the code and try it locally:

   ```sh
   hermitbox example box
   cd box
   bun install
   cp .dev.vars.example .dev.vars   # Turnstile's test keys, which always pass
   bunx wrangler dev                # http://localhost:8787
   ```

   `hermitbox example` comes with Hermitbox. On a Linux machine without it, install it first:

   ```sh
   curl -fsSL https://hbx.sh | sh
   export PATH="$HOME/.local/bin:$PATH"
   hermitbox example box
   ```

   Elsewhere, `git clone https://github.com/hermitbox/hermitbox` and work in
   `hermitbox/examples/box`.

2. In `wrangler.toml`, put your own hostname in `routes` in place of `box.hermitbox.dev`, or set
   `workers_dev = true` and remove `routes` to use your `workers.dev` address.
3. In the Cloudflare dashboard, make a Turnstile widget for that hostname and put its site key in
   `wrangler.toml` as `TURNSTILE_SITE_KEY`.
4. Deploy, then give the Worker the widget's secret key, and, if you like, your own bounds:

   ```sh
   bunx wrangler deploy
   bunx wrangler secret put TURNSTILE_SECRET
   bunx wrangler secret put BOX_LIVE_MACHINES      # optional, each a whole number
   bunx wrangler secret put BOX_ADDRESS_MACHINES
   bunx wrangler secret put BOX_MAX_AGE_DAYS
   ```

5. Open your hostname and click **get my Linux**.

For `hbx browse` and `hbx shot` (a web page's text or a screenshot from inside the machine), also
deploy [examples/browser-worker](https://github.com/hermitbox/hermitbox/tree/main/examples/browser-worker)
and set `BROWSER_SECRET` on both. Without it, a machine works and says it has no browser.

## Limits and cost

Every limit is in `src/limits.ts`, so you can change them in one place; the maximum age and the
counts of live machines are the Worker's secrets, with small defaults without them:

| Limit | Value |
| --- | --- |
| Memory, disk, CPUs | 48 MiB, 128 MiB, 1, no network |
| Awake time | 3 minutes of running kernel over a machine's life; sleep doesn't count |
| Lifetime | Deleted, with its rows, a day after its last use, and at its maximum age (`BOX_MAX_AGE_DAYS`) however often it is used |
| Who can make one | A Turnstile check, a cap on machines an hour, and a cap per address |
| Alive at once | At most `BOX_LIVE_MACHINES` machines, and `BOX_ADDRESS_MACHINES` from one address |

It runs on Cloudflare's Workers paid plan. An awake machine is billed as Durable Object duration and
requests; a sleeping one only as its stored rows (about 2 MB of disk and 20 MB of snapshot). See
Cloudflare's [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
for the rates.

## On a machine you own

The same idea with Hermitbox on your own Linux host, with real isolation (a process, a container,
gVisor or a microVM) instead of a WebAssembly kernel:

```ts
import { Hermitbox } from 'hermitbox'

const box = await new Hermitbox().sandbox()
await box.run('echo "still here" > note')
await box.sleep() // compute stops, the files stay
await box.run('cat note') // the next command wakes it
```

See [Lifecycle](../concepts/lifecycle.md) for what sleep keeps on each tier.
