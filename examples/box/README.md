<!-- SPDX-License-Identifier: Apache-2.0 -->
# Your own Linux computer

Each visitor's own Linux computer, kept across visits, with a URL for each port it serves.

The page makes each visitor a Hermitbox sandbox of their own: install packages, keep files, serve a port at its own URL, leave, and come back to it as it was.

The page opens on one screen: what it is, a button, the command that does the same on your own
machine, and the limits. The click checks Turnstile, makes the computer and opens its terminal. A
cookie names the computer, so the next visit, from the same browser, opens the same one. Close the
tab and the computer sleeps a minute later; open the page again and it wakes, and the page says how
long it slept and how long the wake took.

Inside, the computer is Debian 12 with Node, Python, Git and a C compiler. Everything under the home
folder is kept: `pip install` and `npm install -g` put programs on the `PATH` there, so they are
still installed after a sleep. A `hermitbox` command talks to the page:

```
hermitbox serve PORT COMMAND    run COMMAND and give PORT a URL; kept across sleeps
hermitbox serve PORT 'A && B'   one quoted argument runs as a shell line
hermitbox serve PORT            give PORT a URL now, for something you run yourself
hermitbox ports                 the ports you serve and their URLs
hermitbox stop PORT             stop serving PORT
hermitbox sleep                 put your computer to sleep now; any key wakes it
hermitbox delete --yes          delete your computer and everything in it
hermitbox about                 what this is, its source and licences
```

A served URL keeps working while you are away. A request to it wakes the computer, which starts
every command you served again before it answers, so a page you serve from it is there for whoever
you sent the link to.

## Run it

```sh
cp .dev.vars.example .dev.vars   # your Hermitbox's API URL and key
bun install
bun run dev                      # http://localhost:8787
```

The Hermitbox you point it at needs the container tier and a public address for served URLs: a
server installed with the server preset (`curl -fsSL https://hbx.sh | sudo sh`). To put it on your
own hostname, set the `routes` and `HERMITBOX_API_URL` in `wrangler.toml`, make a Turnstile widget
for the hostname with its site key in `TURNSTILE_SITE_KEY`, and give the Worker its secrets:

```sh
bunx wrangler secret put HERMITBOX_API_KEY
bunx wrangler secret put TURNSTILE_SECRET
bun run deploy
```

## How it works

```
browser ──HTTPS/WebSocket──▶ Cloudflare Worker ──▶ one Durable Object per computer ──HTTPS/WebSocket──▶ Hermitbox host
                                     │                          │                                        ▲
                                     └── Turnstile              └── one Durable Object for the limits    │
browser, at a served URL ─────────────────────────────────────────────────────────────── the host's edge ┘
```

- **The Worker** (`src/worker.ts`) serves the page from `public/`, names each visitor's computer
  with a cookie (`HttpOnly`, `Secure`, `SameSite=Strict`), accepts calls from its own origin only,
  and checks Turnstile before it makes a computer.
- **A computer** (`src/computer.ts`) is a Durable Object holding the sandbox's id, its times and the
  ports it serves. It makes the sandbox through Hermitbox's public API (`src/hermitbox.ts`), carries
  the terminal between the page and the sandbox's agent socket, wakes the sandbox when the page
  opens and reports the wake (`tier` `booted` when it started from its files, `resumed` when the
  host kept its memory), and sets an alarm that puts it to sleep `BOX_LEAVE_S` after the last page
  closes and deletes it when its keep ends.
- **Serving** (`src/serve.ts`) uses the SDK: it writes the command to a file under `/data/.box`,
  starts it with `box.spawn`, and gives the port a URL with `process.expose(port)`, which waits for
  the port to answer and refuses with what the command printed if it never does. A port named
  without a command gets `box.expose(port)` at once.
- **Inside the computer** (`src/inside.ts`): the entrypoint writes the shell's startup files under
  `/tmp`, starts every saved server, then runs the SDK's keep-alive. It runs on every boot, which is
  how a served URL answers after a wake. `hermitbox` is a bash function that prints a private
  terminal escape (OSC 7701) with its arguments; the page (`public/box.js`) catches it and calls the
  Worker. Nothing travels back into the computer but the terminal.
- **The limits** (`src/capacity.ts`, `src/limits.ts`) are one Durable Object every computer asks
  before it is made or woken: a cap on computers awake at once, a cap on computers kept, and a cap
  on new computers from one address an hour. A computer that wakes when the demo is full waits, and
  the page says so and opens it when a place frees.
- **The Hermitbox key** is a secret of the Worker. The page sees the computer's id, state, times
  and served URLs, never the key or an agent token.

Each computer is made with CPU, memory and process limits it `require`s (a host that can't enforce
them refuses instead of making a weaker computer), egress to package registries and Git hosting
only (`REGISTRIES` in `src/inside.ts`), Hermitbox's own idle sleep after 15 minutes without use, and
a `ttl` of `BOX_MAX_AGE_S`, so Hermitbox deletes it even if the Worker never does. Disk use is not
capped per computer; `BOX_KEPT` bounds how many there are.

## Limits

Each limit is a Worker variable; the default in `src/limits.ts` holds without one.

| Variable                                      | Default                       | What it limits                                                                              |
| --------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------- |
| `BOX_AWAKE`                                   | 4                             | Computers awake at once with a page open; one woken by its URL alone is the host's to place |
| `BOX_KEPT`                                    | 40                            | Computers kept, awake or asleep                                                             |
| `BOX_PER_HOUR`                                | 3                             | New computers from one address in `BOX_WINDOW_MS` (an hour)                                 |
| `BOX_KEEP_S`                                  | 86400                         | Seconds a computer is kept after its last visit, a day at most                              |
| `BOX_MAX_AGE_S`                               | 604800                        | Seconds a computer is kept from when it was made, a week at most                            |
| `BOX_LEAVE_S`                                 | 60                            | Seconds after the last page closes before the computer sleeps                               |
| `BOX_IDLE_S`                                  | 900                           | Hermitbox's own idle sleep, for a computer woken by its URL                                 |
| `BOX_PORTS`                                   | 3                             | Ports one computer may serve                                                                |
| `BOX_MEMORY_MB`, `BOX_CPU_MILLIS`, `BOX_PIDS` | 256, 250, 256                 | Each computer's memory, CPU and processes                                                   |
| `BOX_IMAGE`                                   | `node:24-bookworm`, by digest | The image computers are made from                                                           |
