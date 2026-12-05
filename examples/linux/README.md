<!-- SPDX-License-Identifier: Apache-2.0 -->
# Linux in your browser tab

A real Linux kernel boots Alpine in a browser tab, with a shell on a terminal and no server running
it. **Save** takes a snapshot of the whole machine, memory included, stores it and gives you a
link. Opening the link resumes that machine in the opener's own tab: running programs, shell
variables and files in memory are all where they were. Each opener gets a separate copy, so the
link forks the machine instead of sharing it.

It is hosted at <https://linux.hermitbox.dev/>.

## The idea

A snapshot here is everything the machine is: the guest's memory, its devices and its open
terminal session, in one file. Resuming one is not a replay of commands; the kernel carries on from
the instant the snapshot was taken. Because the file is complete, a copy of it is a copy of the
machine, and two people who open the same link get two machines that start identical and then go
their own ways. That is a fork.

Hermitbox does this with sandboxes on Linux hosts you own (snapshot, fork, sleep and wake), for
people and for AI agents. This page shows the same idea with nothing to install.

## How it works

- **The kernel** is [unkernel](https://github.com/pithings/unkernel): Linux compiled to
  WebAssembly with a real memory management unit, running Alpine's aarch64 programs unmodified. The
  page loads its browser build, its kernel (`unkernel.wasm`, about 13 MB) and its Alpine image
  (`alpine.erofs`, about 4 MB, read with byte-range requests). Nothing in them is changed.
- **The terminal** is [xterm.js](https://xtermjs.org/), attached to a login shell on a pty in the
  guest. The shell is detachable, so it survives a snapshot and the restored page takes it over.
- **The machine has no network.** The kernel is started without one, so a guest program can't
  reach anything, here or anywhere else.
- **Saving** snapshots the running kernel (it keeps running), compresses the snapshot with the
  browser's `CompressionStream` and uploads it. An idle machine is about 4 to 5 MB.
- **The Worker** (`src/`) serves the page and stores snapshots in R2. An upload needs a
  [Turnstile](https://developers.cloudflare.com/turnstile/) pass, is rate limited per address
  (5 a minute), is refused over 64 MiB, and is deleted after 7 days. A link names a random id
  of 26 characters.
- **Opening a link** downloads the snapshot, checks it was made by the same kernel build, and starts
  a new kernel from it.

The guest has 512 MiB of memory and one CPU, fixed, because a snapshot resumes only on a machine of
the same size. A snapshot made by another kernel build can't be resumed; the page says so and boots
a fresh machine.

## Which browsers

It needs WebAssembly's JavaScript Promise Integration (JSPI): Chrome or Edge 137 or later, Firefox
153 or later, Safari 27 or later. Elsewhere the page says what is missing and which browsers work.

## Run it yourself

From a clone of this repository, after `bun install`:

```sh
bun examples/linux/scripts/vendor.ts      # fetches the pinned unkernel, Alpine image and xterm.js
cd examples/linux
bunx wrangler dev \
  --var TURNSTILE_SITEKEY:1x00000000000000000000AA \
  --var TURNSTILE_SECRET:1x0000000000000000000000000000000AA
```

Open <http://localhost:8787/>. Those two values are Cloudflare's Turnstile test keys, which always
pass; snapshots go to a local R2 bucket that wrangler keeps under `.wrangler/`.

`scripts/vendor.ts` downloads every file at the version `vendor.json` pins and checks its digest
first. To host it on your own Cloudflare account, create an R2 bucket and a Turnstile widget, put
their names in `wrangler.toml`, set the widget's secret with `wrangler secret put
TURNSTILE_SECRET`, add a lifecycle rule that deletes objects under `m/` after 7 days, put the
kernel's source copy in the bucket with `bun examples/linux/scripts/source.ts --upload` (the page
links it, as GPL-2.0 asks), and `wrangler deploy`.

Tests:

```sh
bun test examples/linux/test                                     # the Worker
bun examples/linux/test/browser.ts http://localhost:8787 shots   # the page, in Playwright's Chromium
```

## Licences

This example is Apache-2.0. unkernel's kernel is GPL-2.0 (Linux, and BusyBox in its base system)
and its JavaScript SDK MIT; it runs here as its own program, unmodified, and is never linked into
Hermitbox. The page links the exact source of the build it serves: the unkernel commit in
`vendor.json`, a copy of that commit's source served at `/source/`, and the Linux release it builds
on. Alpine's packages carry their own licences. xterm.js is MIT. The fonts are the design system's,
under the OFL-1.1.
