<!-- SPDX-License-Identifier: Apache-2.0 -->
# The playground

A page that opens a shell in a real Hermitbox sandbox on your own server.

The page opens on one screen: what it is, a start button, the command that does the same on your own machine, and the limits. Nothing
is made until the click; then the page checks Turnstile, makes the sandbox and opens its shell,
with the time it took. The rest of the explanation is under "how it works". To build it on your
own server, step by step, see
[Get your own sandbox on a real server](../../docs/showcases/get-your-own-sandbox.md).

Hermitbox's verbs are a command inside the sandbox:

```
hermitbox help                         the verbs
hermitbox sleep                        stop using CPU; the next key you type wakes it
hermitbox snapshot                     save the sandbox as it is now
hermitbox snapshots                    list its snapshots
hermitbox fork [--isolation gvisor]    snapshot, then a second live sandbox in a split beside it
hermitbox tiers                        the isolation tiers, and how to ask for one
hermitbox stats                        CPU, memory and processes against the limits
hermitbox delete                       delete this sandbox
```

Each verb prints a `[  OK  ]` line with the API's own time, or `[FAILED]` with the reason. Ask a
fork for a tier the host doesn't serve and the refusal names what is missing; `hb` is a short
name for the command.

## How it works

```
browser ──HTTPS/WebSocket──▶ Cloudflare Worker ──▶ one Durable Object per visitor ──HTTPS/WebSocket──▶ Hermitbox host
                                     │                         │
                                     └── Turnstile             └── one Durable Object for the global limits
```

- **The Worker** (`src/worker.ts`) serves the page from `public/`, gives each visitor a session
  named by a cookie, and checks Turnstile before the session makes its first sandbox.
- **A visitor's session** (`src/session.ts`) is a Durable Object. It holds the ids of the
  visitor's sandboxes, calls Hermitbox's public API for each verb, and carries the terminal:
  the page's socket on one side, the sandbox's agent socket on the other. When a keystroke
  arrives for a sleeping sandbox it wakes it first, then opens the terminal, then forwards the
  key. An alarm deletes everything the session made when its lifetime ends, or `PLAY_ABANDON_S`
  after its last page closed, so a closed tab gives its slot back in minutes.
- **The limits** (`src/capacity.ts`, `src/limits.ts`) are one Durable Object every session asks
  before it makes a sandbox: a cap on sandboxes running at once, a cap per visitor (the original
  and one fork), and a cap on how many sessions one address may start in an hour. A refusal for
  a full playground carries how long until the first lease ends by itself (`retryAfterS`, and
  `Retry-After`); the page says so, waits, checks `/api/capacity` and starts the visitor's
  sandbox once a slot frees, after a fresh Turnstile check.
- **The `hermitbox` command** (`src/command.ts`) is two shell functions, `hermitbox` and `hb`.
  A sandbox runs as an ordinary user, so the entrypoint writes them to a file under `/tmp` on
  every start, before the SDK's keep-alive, and the make request sets `ENV` to that file, which
  the terminal's interactive shell reads. A verb prints a private terminal escape (OSC 7701) with
  its arguments and returns; the page (`public/play.js`) catches the escape in xterm.js, runs the
  verb through the Worker, and prints the result in place of the shell's next prompt. Nothing
  travels back into the sandbox, and the sandbox, with no network, reaches nothing itself.
- **The Hermitbox key** is a secret of the Worker. The page sees sandbox ids, states and times,
  never the key or an agent token.

Each sandbox is made with `network: 'none'` (no internet at all), CPU, memory and process limits
that it `require`s (a host that can't enforce them refuses instead of making a weaker sandbox),
and a `ttl` that ends with the session, so Hermitbox deletes it even if the Worker never does.
The session's lifetime is fifteen minutes at most; a variable can shorten it, never lengthen it.

## A Run button for any page

The same Worker serves `run.js`, a script any web page can add to turn a code block into a Run
button:

```html
<script src="https://play.hermitbox.dev/run.js" defer></script>

<pre data-hermitbox-run><code>echo hello | tr a-z A-Z</code></pre>
```

Only blocks marked `data-hermitbox-run` get a button. A click opens a small frame from the
playground below the block (`public/embed.html`). The frame asks Turnstile, sends the block's
text to `/api/run`, and shows what it printed with the time each step took. `src/run.ts` makes
one throwaway sandbox for the run (no network, the same limits, a `ttl` of a minute and a half),
runs the text with `sh -c` for at most twenty seconds, deletes the sandbox and releases its lease.
Runs share the global cap with sessions and have their own per-address allowance
(`PLAY_RUNS_PER_HOUR`, 10 by default). The embedding page learns only the frame's height and when
the run is done; it never talks to Hermitbox.

## Run it yourself

To try the page on your own machine against a Hermitbox you run, from this directory:

```sh
bun install
cp .dev.vars.example .dev.vars   # your Hermitbox's API URL and key, and Turnstile's test keys
bun run dev                      # http://localhost:8787
```

To host it, you need a Linux server with a public address and a hostname whose DNS A record points
at it, and a Cloudflare account.

1. Install Hermitbox on the server, as root, with the server preset:

   ```sh
   curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=play-api.example.com sh
   ```

   It prints the API URL and a key. Allow inbound TCP 80 and 443 (and SSH). `host/` has the same
   setup for Hetzner Cloud: `host/hetzner.sh` makes a firewall that admits only 22, 80 and 443
   and a small server with `host/cloud-init.yaml`, which turns off SSH passwords and runs the
   installer.

2. Make a Turnstile widget for your playground's hostname in the Cloudflare dashboard.

3. From this directory, after `bun install`, set the Worker's
   configuration and deploy it:

   ```sh
   # wrangler.toml: HERMITBOX_API_URL and TURNSTILE_SITE_KEY under [vars]
   bunx wrangler@4.160.0 secret put HERMITBOX_API_KEY
   bunx wrangler@4.160.0 secret put TURNSTILE_SECRET
   bun run deploy
   ```

| Variable               | Default       | What it limits                                                           |
| ---------------------- | ------------- | ------------------------------------------------------------------------ |
| `PLAY_CONCURRENT`      | 4             | Sandboxes running at once, every visitor together                        |
| `PLAY_PER_SESSION`     | 2             | Sandboxes one visitor holds: the original and a fork                     |
| `PLAY_STARTS_PER_HOUR` | 3             | Sessions one address may start per window                                |
| `PLAY_RUNS_PER_HOUR`   | 10            | Run-button runs one address may make per window                          |
| `PLAY_WINDOW_MS`       | one hour      | That window                                                              |
| `PLAY_LIFETIME_S`      | 900           | A session's life; never more than 900                                    |
| `PLAY_ABANDON_S`       | 180           | How long a session outlives its last open page                           |
| `PLAY_CPU_MILLIS`      | 250           | CPU per sandbox, in thousandths of a core                                |
| `PLAY_MEMORY_MB`       | 256           | Memory per sandbox                                                       |
| `PLAY_PIDS`            | 128           | Processes per sandbox                                                    |
| `PLAY_IMAGE`           | `alpine:3.22` | The image each sandbox runs; the server preset's allowlist must admit it |

## Limits worth knowing

- Hermitbox reserves memory for a sandbox in units of 512 MB and 250 ms of CPU, as many as its
  largest resource asks for; the defaults here are one unit each. On a 4 GB server, the server
  preset's own services leave room for about one, so a playground that should hold a sandbox and
  its fork for a few visitors at once wants 8 GB. Set `PLAY_CONCURRENT` to what the host holds. A
  host that is full answers `no_room`, and the page says to try again in a minute.
- A sandbox's own disk is bounded by the host's free-disk floor, not by a per-sandbox quota; the
  cap on sandboxes at once and their fifteen-minute life keep the total small.
- A snapshot of a running sandbox restarts it, so its shell starts again; the terminal reopens on
  the next key.
- The tests in `test/` cover the limits, the terminal's frames, the Turnstile check and the
  origin and cookie rules. Run them with `bun test examples/play/test` from the repository's root.
