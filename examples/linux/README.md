<!-- SPDX-License-Identifier: Apache-2.0 -->
# Hermitbox Linux, in your tab

A Linux machine boots in a browser tab the moment the page opens, with no server running it, and
Hermitbox's verbs work on it as commands typed in its shell:

| Command                      | What happens                                                                                                                                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hbx sleep`                  | The kernel stops and its memory is freed; the machine is kept as a snapshot. Your next key wakes it, about a quarter of a second later, with every process where it was. A tab hidden for a minute does the same. |
| `snapshot [name]`            | Saves this moment: memory, running processes, open shell, files.                                                                                                                                                  |
| `rewind [name]`              | Goes back to a snapshot, or to `boot`. Break the machine (`rm -rf /bin /sbin`), then rewind it.                                                                                                                   |
| `fork`                       | A second machine from this exact moment, in a split beside the first (tmux-style), each going its own way. `exit` in a fork closes it.                                                                            |
| `share`                      | Uploads a snapshot and prints a link. Whoever opens it gets their own copy of the machine, as it was.                                                                                                             |
| `hbx reset`, `about`, `help` | A fresh machine; what runs here, with its licences and source; the list.                                                                                                                                          |

Each prints what it did and how long it took. The page itself is one terminal per machine and a
status line: no buttons.

It is hosted at <https://linux.hermitbox.dev/>.

## The idea

A snapshot here holds the whole machine: the guest's memory, its devices and its open terminal
session. Resuming one carries on from the instant it was taken, so sleeping is a snapshot and a
stop, waking is a restore, rewinding restores an older snapshot, and a fork restores the same one
twice.

Hermitbox does the same with sandboxes on Linux machines you own, for people and for AI agents.
This page shows its verbs with nothing to install.

## How it works

The kernel is [unkernel](https://github.com/pithings/unkernel): Linux compiled to WebAssembly with
a real memory management unit, running Alpine's aarch64 programs unmodified. The page loads its
browser build, its kernel (`unkernel.wasm`, about 13 MB) and its Alpine image (`alpine.erofs`,
about 4 MB, read with byte-range requests), all unchanged.

Hermitbox Linux is that Alpine, set up at boot by `public/guest.js`: its name in `/etc/os-release`,
its host name, its prompt, and shell functions (`snapshot`, `fork`, …) that run `hermitbox`, an
unkernel host command. The guest runs it like any program and the page answers it
(`public/app.js`), so each verb runs in the page while the guest waits.

Each machine is its own kernel with its own [xterm.js](https://xtermjs.org/) pane, attached to a
detachable login shell on a pty. The shell survives a snapshot, and the restored machine's pane
takes it over. A tab runs up to 4 machines (2 on a phone or a device with less memory), each with
its own 512 MiB.

The kernel starts without a network device, so a program in the guest can reach nothing outside
it.

Snapshots for `sleep`, `rewind` and `fork` stay in the tab: about 25 MiB each for an idle machine,
with the last 5 and `boot` kept per machine. Only `share` uploads one, compressed in the browser
with `CompressionStream` to about 4 to 5 MB for an idle machine.

The Worker (`src/`) serves the page and stores shared snapshots in R2. An upload needs a
[Turnstile](https://developers.cloudflare.com/turnstile/) pass, which stays invisible unless
Cloudflare asks for a challenge. Uploads are rate limited to 5 a minute per address, refused over
64 MiB, and deleted after 7 days. A link names a random id of 26 characters. Opening one downloads
the snapshot, checks that the same kernel build made it, and starts a new kernel from it.

The guest has 512 MiB of memory and one CPU, fixed, because a snapshot resumes only on a machine of
the same size. A snapshot from another kernel build can't be resumed; the page says so and boots a
fresh machine.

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
bun examples/linux/test/browser.ts http://localhost:8787 shots   # every command, in Playwright's Chromium
```

## Licences

This example is Apache-2.0. unkernel's kernel is GPL-2.0 (Linux, and BusyBox in its base system)
and its JavaScript SDK MIT; it runs here as its own program, unmodified, and is never linked into
Hermitbox. The page links the exact source of the build it serves: the unkernel commit in
`vendor.json`, a copy of that commit's source served at `/source/`, and the Linux release it builds
on. Alpine's packages carry their own licences. xterm.js is MIT. The fonts are the design system's,
under the OFL-1.1.
