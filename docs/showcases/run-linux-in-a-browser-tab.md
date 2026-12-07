---
title: Run Linux in your visitor's browser tab
description: Boot a real Linux kernel in each visitor's own browser tab, with no server running it, and let them snapshot it, rewind it, fork it and share it as a link.
agent: >-
  Rebuild Hermitbox's linux example in my own Cloudflare account, following
  https://docs.hermitbox.dev/showcases/run-linux-in-a-browser-tab/. Check first that I have Bun and a
  Cloudflare account, ask me for the hostname the Turnstile widget is for, and never print the
  Turnstile secret key: put it in with wrangler secret put.
---

# Run Linux in your visitor's browser tab

The quickest way to get the code is the CLI: `hermitbox example linux` writes it into `./linux`,
a project of its own, and prints the commands that run it.

Try it: [linux.hermitbox.dev](https://linux.hermitbox.dev). Linux boots as the page opens, in about
a second, on your own CPU. Type `snapshot`, break something with `rm -rf /bin /sbin`, then
`rewind`. Type `share` and send the link: whoever opens it gets their own copy of your machine, as
it was.

## Who needs this

- **Docs and tutorials with a terminal.** A reader gets a shell on the page they are reading, and
  you run nothing for them: the machine runs in their tab.
- **Bug reports and teaching.** Get a machine into the state you want to show, share it, and the
  person who opens the link starts from that exact state, running processes included.
- **Trying a command-line tool before installing it.** A visitor types your commands in a real
  Linux with nothing to install.

What makes it cheap: the kernel runs on the visitor's CPU, so a visitor costs you the static files
and nothing more. The one thing kept on a server is a shared snapshot, for 7 days.

## How it works

The kernel is [unkernel](https://github.com/pithings/unkernel): Linux compiled to WebAssembly,
running Alpine's aarch64 programs unmodified. A browser with WebAssembly's JavaScript Promise
Integration runs it: Chrome or Edge 137 or later, Firefox 153 or later, Safari 27 or later.

| Part | What it is |
| --- | --- |
| The page | Static files: unkernel's browser build and kernel (about 13 MB), its Alpine image (about 4 MB, read in byte ranges), xterm.js, and the page's own script |
| The machine | One kernel per pane, 512 MiB and one CPU, with no network device, so a program in it can reach nothing outside it |
| The verbs | `snapshot`, `rewind`, `fork`, `hbx sleep` and `share` are commands in the guest that the page answers, so each runs in the page while the guest waits |
| A snapshot | The guest's whole memory, its devices and its open shell. Resuming one carries on from the instant it was taken. Snapshots for sleep, rewind and fork stay in the tab |
| The Worker | Serves the page, answers the image's byte ranges, and keeps shared snapshots in R2: Turnstile before an upload, 5 uploads a minute per address, 64 MiB at most, deleted after 7 days |

The code is [examples/linux](https://github.com/hermitbox/hermitbox/tree/main/examples/linux):
`public/app.js` is the page, `public/guest.js` sets up the guest, `src/snapshots.ts` is the Worker.

## Build it in your account

You need [Bun](https://bun.sh) and a Cloudflare account with R2 turned on, which holds the shared
snapshots.

1. Get the code and try it locally:

   ```sh
   hermitbox example linux
   cd linux
   bun install
   cp .dev.vars.example .dev.vars   # Turnstile's test keys, which always pass
   bun run dev                      # fetches unkernel, Alpine and xterm.js, then wrangler dev
   ```

   Open http://localhost:8787. `scripts/vendor.ts` downloads each file at the version `vendor.json`
   pins and checks its digest before writing it.

2. Make an R2 bucket and give it a lifecycle rule that deletes objects under `m/` after 7 days.
   Put its name in `wrangler.toml` under `[[r2_buckets]]`.
3. In the Cloudflare dashboard, make a Turnstile widget for your hostname and put its site key in
   `wrangler.toml` as `TURNSTILE_SITEKEY`. Put your hostname in `routes`, or set
   `workers_dev = true` and remove `routes` to use your `workers.dev` address.
4. Put the kernel's source in the bucket. The page links it, as the GPL-2.0 asks of anyone who
   serves the kernel:

   ```sh
   bun scripts/source.ts --upload
   ```

5. Deploy, then give the Worker the widget's secret key:

   ```sh
   bun run deploy
   bunx wrangler secret put TURNSTILE_SECRET
   ```

6. Open your hostname. The machine boots; type `help`.

## Limits and cost

| Limit | Value |
| --- | --- |
| Machine | 512 MiB of memory and one CPU, fixed, because a snapshot resumes only on a machine of the same size; no network |
| Machines in a tab | Up to 4, side by side (2 on a phone) |
| Speed | Shell work is quick. Compute-heavy work is many times slower than native, since the CPU is emulated |
| Shared snapshots | Turnstile before each upload, 5 a minute per address, 64 MiB at most, kept 7 days |
| Kernel upgrades | A snapshot resumes only on the kernel build that made it; the page says so and boots a fresh machine |

The page and its files are served as Workers static assets. A shared snapshot of an idle machine
is about 4 to 5 MB, stored in R2: Cloudflare's free tier covers 10 GB of storage a month, and the
7-day expiry keeps the total small. See Cloudflare's
[R2 pricing](https://developers.cloudflare.com/r2/pricing/) for the rates above it.

## On a machine you own

The same verbs with Hermitbox on your own Linux host, with real isolation (a process, a container,
gVisor or a microVM) in place of a kernel in a tab:

```ts
import { Hermitbox } from 'hermitbox'

const box = await new Hermitbox().sandbox()
await box.write('state.txt', 'v1')
const snapshot = await box.snapshot()
const fork = await snapshot.fork() // a second sandbox from that moment
await fork.write('state.txt', 'v2')
console.log(await box.read('state.txt'), await fork.read('state.txt')) // v1 v2
await box.sleep() // compute stops, the files stay
```

See [Lifecycle](../concepts/lifecycle.md) for what sleep keeps on each tier.
