---
title: Get your own sandbox on a real server
description: Give each visitor a real Hermitbox sandbox on a server you run, with a terminal in their browser tab, no internet and a fifteen-minute life.
agent: >-
  Rebuild Hermitbox's play example for me, following
  https://docs.hermitbox.dev/showcases/get-your-own-sandbox/. Check first that I have Bun, a
  Cloudflare account and a Linux server with a public address and a hostname pointing at it, ask me
  for the hostname the Turnstile widget is for, and never print the Hermitbox API key or the
  Turnstile secret key: put each in with wrangler secret put.
---

# Get your own sandbox on a real server

The quickest way to get the code is the CLI: `hermitbox example play` writes it into `./play`, a
project of its own, and prints the commands that run it.

Try it: [play.hermitbox.dev](https://play.hermitbox.dev). Click **start** and you get a shell in a
sandbox of your own on a real server. Type `hermitbox sleep`, then any key to wake it, and
`hermitbox fork` to get a second sandbox beside the first. Every step prints how long it took.

## Who needs this

- **A product with a command line, shown on its own page.** A visitor runs your tool in a real
  Linux shell before installing anything, on a server you control, with your image.
- **Docs with a Run button.** Any page can turn a code block into a button that runs it in a
  throwaway sandbox and shows what it printed (see [A Run button](#a-run-button-for-any-page)).
- **Showing what an AI agent's computer is like.** The page is the same sandbox an agent gets from
  Hermitbox on your own machine: it sleeps, wakes on the next key, and copies with a fork.

Nothing here is emulated: each visitor gets a real sandbox on a Hermitbox host, with the host's
isolation tiers. For one computer a visitor keeps across visits and serves ports from, see
[Get your own Linux computer](get-your-own-linux.md).

## How it works

```
browser ──HTTPS/WebSocket──▶ Cloudflare Worker ──▶ one Durable Object per visitor ──HTTPS/WebSocket──▶ Hermitbox host
```

| Part | What it is |
| --- | --- |
| The Worker | Serves the page, gives each visitor a session named by a cookie, and checks Turnstile before the session makes its first sandbox |
| A visitor's session | A Durable Object that holds the visitor's sandboxes, calls Hermitbox's public API for each verb, and carries the terminal between the page and the sandbox |
| The limits | One Durable Object every session asks before making a sandbox: a cap on sandboxes at once, on sandboxes per visitor, and on sessions per address an hour |
| The `hermitbox` command | Two shell functions inside the sandbox. A verb prints a private terminal escape; the page catches it and runs the verb through the Worker, so nothing travels back into the sandbox |
| The Hermitbox host | A Linux server you run, installed with the server preset. Its API key is a secret of the Worker and never reaches the browser |

Each sandbox has no network at all, and CPU, memory and process limits that it requires: a host
that can't enforce them refuses instead of making a weaker sandbox. Its `ttl` ends with the
session, so Hermitbox deletes it even if the Worker never does.

The code is [examples/play](https://github.com/hermitbox/hermitbox/tree/main/examples/play):
`src/worker.ts` is the Worker, `src/session.ts` the session, `src/capacity.ts` and
`src/limits.ts` the limits, `public/play.js` the page.

## Build it on your own server

You need [Bun](https://bun.sh), a Cloudflare account, and a Linux server with a public address and
a hostname whose DNS A record points at it.

1. Get the code and try it locally against a Hermitbox you already run:

   ```sh
   hermitbox example play
   cd play
   bun install
   cp .dev.vars.example .dev.vars   # your Hermitbox's API URL and key, and Turnstile's test keys
   bun run dev                      # http://localhost:8787
   ```

   `hermitbox example` comes with Hermitbox. On a Linux machine without it, install it first:

   ```sh
   curl -fsSL https://hbx.sh | sh
   export PATH="$HOME/.local/bin:$PATH"
   hermitbox example play
   ```

2. Install Hermitbox on the server, as root, with the server preset:

   ```sh
   curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=play-api.example.com sh
   ```

   It prints the API URL and a key. Allow inbound TCP 80 and 443, and SSH. The example's `host/`
   directory does this on Hetzner Cloud: a firewall that admits only 22, 80 and 443, and a
   cloud-init file that turns off SSH passwords and runs the installer.

3. In `wrangler.toml`, put your server's API URL in `HERMITBOX_API_URL`, and your own hostname in
   `routes` in place of `play.hermitbox.dev`.
4. In the Cloudflare dashboard, make a Turnstile widget for that hostname and put its site key in
   `wrangler.toml` as `TURNSTILE_SITE_KEY`.
5. Give the Worker its secrets and deploy:

   ```sh
   bunx wrangler@4.160.0 secret put HERMITBOX_API_KEY
   bunx wrangler@4.160.0 secret put TURNSTILE_SECRET
   bun run deploy
   ```

6. Open your hostname and click **start**.

## Limits

Every limit is a variable of the Worker, read in `src/limits.ts`, with these defaults:

| Variable | Default | What it limits |
| --- | --- | --- |
| `PLAY_CONCURRENT` | 4 | Sandboxes running at once, every visitor together |
| `PLAY_PER_SESSION` | 2 | Sandboxes one visitor holds: the original and a fork |
| `PLAY_STARTS_PER_HOUR` | 3 | Sessions one address may start in an hour |
| `PLAY_RUNS_PER_HOUR` | 10 | Run-button runs one address may make in an hour |
| `PLAY_WINDOW_MS` | 3600000 | The window both hourly limits count over, in milliseconds |
| `PLAY_LIFETIME_S` | 900 | A session's life, never more than fifteen minutes |
| `PLAY_ABANDON_S` | 180 | How long a session outlives its last open page |
| `PLAY_CPU_MILLIS`, `PLAY_MEMORY_MB`, `PLAY_PIDS` | 250, 256, 128 | CPU (thousandths of a core), memory and processes per sandbox |
| `PLAY_IMAGE` | `alpine:3.22` | The image each sandbox runs; the server preset's allowlist must admit it |

Hermitbox reserves memory in units of 512 MB and CPU in units of 250 ms, so set `PLAY_CONCURRENT`
to what your server holds after its own services. When it is full, the page says how long until a
slot frees and starts the visitor's sandbox then.

It runs on one server you pay for and a Worker on Cloudflare: see Cloudflare's
[Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) for
the Worker's side.

## A Run button for any page

The same Worker serves `run.js`. Add it to any page and mark a code block:

```html
<script src="https://play.example.com/run.js" defer></script>

<pre data-hermitbox-run><code>echo hello | tr a-z A-Z</code></pre>
```

A click checks Turnstile, makes one throwaway sandbox with the same limits, runs the block for at
most twenty seconds, shows what it printed and deletes the sandbox. The page that embeds it never
talks to Hermitbox.
