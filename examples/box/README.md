# A Linux box that sleeps for free

A Linux terminal in a Durable Object that sleeps when you stop typing.

A real Linux kernel, running inside one Cloudflare Durable Object, reached
from a terminal in your browser. When you stop typing, the machine is saved
and the object leaves memory. When you press a key, it comes back where it
was: the same shell, the same variables, the same files.

Try it at [box.hermitbox.dev](https://box.hermitbox.dev).

## The idea in plain words

A sandbox that is always on costs money all the time, even when nobody uses
it. Most sandboxes are idle most of the time. So the useful trick is a machine
that sleeps when nobody is looking, costs (almost) nothing while it sleeps,
and wakes fast enough that the person typing doesn't notice.

Durable Objects already work that way. An object is a small program with its
own SQLite database. Cloudflare keeps it in memory while it has work, and
evicts it when it is idle; its database stays. A WebSocket can stay open while
the object is evicted, and the next message on it starts the object again.

This example puts a Linux machine in that shape:

| The machine | Where it lives |
| --- | --- |
| The CPU and kernel | [unkernel](https://github.com/pithings/unkernel): Linux built for WebAssembly, with an aarch64 emulator for programs. It boots its base system (busybox and a shell). |
| The disk | A block device whose 4 KiB blocks are rows in the object's SQLite database (`src/disk.ts`). Blocks never written take no rows. |
| Sleep | After 20 seconds without a keystroke (5 with no tab open), or on `hbx sleep`, the kernel's memory is snapshotted into the same database and the kernel stops (`src/snapshot.ts`). Nothing is left running, so Cloudflare can evict the object. |
| Wake | Your next key arrives on the open WebSocket. Cloudflare starts the object, which reads the snapshot back and resumes the kernel; the key goes to the shell that was waiting for it (`src/box.ts`). |
| Coming back | The page keeps the machine's id (in the address and the browser's storage). Close the tab, open the page again: it finds the same machine, asleep, with its screen, until the machine is deleted. |
| `hbx` | A program in the guest's PATH that the object answers itself, through unkernel's host commands (`src/commands.ts`): `hbx sleep` puts the machine to sleep now, `hbx stats` says what it uses and how its last wake went, `hbx about` lists what runs here. |
| `hbx browse`, `hbx shot` | The guest has no network and no room for a browser, so these ask the object, which asks the browser Worker ([`examples/browser-worker`](../browser-worker), Kitesurf) through a service binding (`src/browser.ts`): `hbx browse URL` prints a page's title and text, and `hbx shot URL > page.png` writes it as a 1280x720 PNG. |
| The prompt | The kernel's own initramfs, with a small archive appended at boot (`src/guest.ts`): Hermitbox's prompt, the box's name as host name, and the base system's start-up script without its notes. No program of unkernel's is changed. |
| The terminal | xterm.js in the page, joined to the object by that WebSocket. |

A first visit shows what you get and the Hermitbox code for the same, and makes
nothing until you click **get my Linux** ([the showcase](https://github.com/hermitbox/hermitbox/blob/main/docs/showcases/get-your-own-linux.md)
rebuilds it in your own account). The page then prints a systemd-style line for
each step it sees finish: the Turnstile check (invisible unless Cloudflare asks),
the object made, Linux booted, and every sleep and wake, with how long it took
and whether the object had really left memory. Those times are measured in the
page, from your key to the answer: a Worker's clock stands still while it
computes, so it can't time itself.

## Limits

Each box has 48 MB of memory, 128 MB of disk, one CPU and no network. Its
kernel may run for 3 minutes in all over its life (it sleeps whenever you stop
typing, and sleeping doesn't count), and it is deleted a day after its last use,
or at its maximum age, whichever comes first (`src/limits.ts`). A box needs a
Turnstile check, and one Durable Object (`src/gate.ts`) caps how many boxes the
demo makes in an hour, how many one address may make, and how many are alive at
once, overall and from one address. The maximum age and the two counts of live
boxes come from the Worker's secrets `BOX_MAX_AGE_DAYS`, `BOX_LIVE_MACHINES` and
`BOX_ADDRESS_MACHINES`, with small defaults without them; a click the gate
refuses says which limit it met. A box may fetch 20 pages through the browser Worker over its
life, so the boxes an hour also cap the pages an hour.

What is rough:

- The guest sees a 4 GB file system on `/data` (the size of unkernel's disk
  template), but only 128 MB of it can be written; past that, writes fail with
  an I/O error rather than "disk full".
- 48 MB, not 64: a Durable Object's isolate has 128 MB, and a wake holds the
  guest's memory twice (the snapshot being read and the new kernel). A 64 MB
  guest boots and sleeps, but its restore goes over the limit.
- No JIT: Workers don't compile WebAssembly at run time, so guest programs run
  on unkernel's interpreter. A shell is quick; CPU-heavy programs are slow.
- No network in the guest. unkernel can take a network backend; this demo
  doesn't give it one. Pages come through `hbx browse` and `hbx shot`, which a
  browser outside the guest fetches.
- Changes outside `/data` live in the guest's memory: they survive sleep
  (they are in the snapshot) but not a reboot.

## Run it yourself

You need [Bun](https://bun.sh) and a Cloudflare account on the Workers paid
plan (Durable Objects with SQLite). From this directory:

```sh
bun install
cp .dev.vars.example .dev.vars   # Turnstile's test keys, which always pass
bunx wrangler dev                # http://localhost:8787
bun run check                    # types and tests
```

To deploy it to your account:

1. Make a Turnstile widget for your hostname in the Cloudflare dashboard and
   put its site key in `wrangler.toml` (`TURNSTILE_SITE_KEY`).
2. `bunx wrangler deploy`
3. `bunx wrangler secret put TURNSTILE_SECRET` with the widget's secret key.
4. For `hbx browse` and `hbx shot`, deploy [`examples/browser-worker`](../browser-worker)
   on the same account and `bunx wrangler secret put BROWSER_SECRET` with its secret.
   Without it, a box works and says it has no browser.

Or hand it to your agent:

```text
Read https://github.com/hermitbox/hermitbox/tree/main/examples/box and explain how a Linux
kernel runs inside a Cloudflare Durable Object there, then deploy it to my own Cloudflare
account following its README.
```

## What a box holds while it sleeps

A sleeping box is only rows in SQLite: its disk (about 2 MB to start) and its
snapshot (about 20 MB). Nothing of it is running. An awake box is a Durable
Object in memory; it sleeps after 20 seconds without input, and every box is
deleted a day after its last use, its rows included.

## Files

- `src/worker.ts`: the page, making boxes, and passing each terminal to its box.
- `src/box.ts`: the Durable Object that runs the kernel, sleeps and wakes it.
- `src/disk.ts`: the SQLite block device.
- `src/snapshot.ts`: storing a snapshot in SQLite rows.
- `src/gate.ts`: the caps on boxes alive and per address.
- `src/limits.ts`: every limit in one place.
- `public/`: the page.

unkernel is `MIT AND GPL-2.0-only`: its SDK is MIT, its Linux kernel GPL-2.0.
This example runs a build from [hermitbox/unkernel](https://github.com/hermitbox/unkernel),
a fork of unkernel 0.3.0-261202-b033dc7 with one change to its JavaScript: in
Workers, an idle kernel's short waits use timers alone, never
`Atomics.waitAsync`, whose rare wake-up there left the kernel stopped. The
kernel is unmodified. The package is the fork's release `v0.3.0-261202-b033dc7.hermitbox.1`, and its
source, the kernel's included, is in that repository at the release's commit.
