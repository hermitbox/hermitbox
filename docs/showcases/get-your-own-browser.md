---
title: Get your own browser on Cloudflare
description: Give each visitor a web browser of their own, in a Cloudflare Durable Object, that loads pages in a browser engine running in Workers and keeps their screenshots in its own SQLite database.
agent: >-
  Rebuild Hermitbox's browser example in my own Cloudflare account, following
  https://docs.hermitbox.dev/showcases/get-your-own-browser/. Check first that I have Bun and Docker
  and that my account is on the Workers paid plan, ask me for the hostname the Turnstile widget is
  for, and never print the Turnstile secret or the engine's shared secret: put them in with wrangler
  secret put.
---

# Get your own browser on Cloudflare

Try it: [browser.hermitbox.dev](https://browser.hermitbox.dev). Click **get my browser**, type an
address, watch the page load, close the tab, come back: your pages are still there.

## Who needs this

- **An agent that has to look at the web.** Each agent, or each user of one, gets a browser of its
  own that keeps what it saw, without a Chromium to host.
- **Link previews and page checks.** A product shows a page as it renders, or checks that a page
  still looks right, per user, with a record kept beside the user's other data.
- **A record of what was seen.** Each visit keeps its address, time and screenshot in the user's own
  database, so the user can go back to it later.

What makes it cheap enough to give one to everyone: the browser holds no running process. Between
pages it is only rows in its database, and each page runs in a short-lived isolate.

## How it works

Each visitor's browser is one [Durable Object](https://developers.cloudflare.com/durable-objects/):
a small server Cloudflare runs on demand, with its own SQLite database. The pages are loaded by
[Kitesurf](https://github.com/cloudflare/kitesurf), a browser engine compiled to WebAssembly that
runs in Workers, with no Chromium. It runs in a Worker of its own, the engine, which the demo calls
over a service binding.

| Part | What it is |
| --- | --- |
| The Worker | Serves the page, checks Turnstile, makes a browser on the click, and passes each address to it |
| The browser | One Durable Object per visitor; its id is in the page's address, so coming back finds it |
| The engine | [examples/browser-worker](https://github.com/hermitbox/hermitbox/tree/main/examples/browser-worker): Kitesurf behind a small API, reached by service binding with a shared secret; each page runs its scripts in a [Dynamic Worker](https://developers.cloudflare.com/dynamic-workers/), an isolate of its own |
| The pages | Each visit's address, time and outcome, and its screenshot as rows in the browser's SQLite database |

The code is [examples/browser](https://github.com/hermitbox/hermitbox/tree/main/examples/browser):
`src/browser.ts` is the Durable Object, `src/pages.ts` the kept pages, `src/engine.ts` the call to
the engine, `src/gate.ts` the caps.

## Build it in your account

You need [Bun](https://bun.sh), Docker (to fetch Kitesurf's build) and a Cloudflare account on the
Workers paid plan (Durable Objects with SQLite, and Dynamic Workers for the engine).

1. Deploy the engine, following
   [its README](https://github.com/hermitbox/hermitbox/tree/main/examples/browser-worker), and give
   it a shared secret:

   ```sh
   git clone https://github.com/hermitbox/hermitbox
   cd hermitbox/examples/browser-worker
   bun install && bun run fetch
   bunx wrangler deploy
   bunx wrangler secret put BROWSER_SECRET
   ```

2. In `examples/browser/wrangler.toml`, put your own hostname in `routes` in place of
   `browser.hermitbox.dev`, or set `workers_dev = true` and remove `routes` to use your `workers.dev`
   address.
3. In the Cloudflare dashboard, make a Turnstile widget for that hostname and put its site key in
   `wrangler.toml` as `TURNSTILE_SITE_KEY`.
4. Deploy the demo, then give it the widget's secret key, the engine's secret, and, if you like, your
   own bounds:

   ```sh
   cd ../browser
   bun install
   bunx wrangler deploy
   bunx wrangler secret put TURNSTILE_SECRET
   bunx wrangler secret put BROWSER_SECRET          # the same as the engine's
   bunx wrangler secret put BROWSER_PAGES_PER_DAY   # optional, each a whole number
   bunx wrangler secret put BROWSER_LIVE_BROWSERS
   bunx wrangler secret put BROWSER_ADDRESS_BROWSERS
   bunx wrangler secret put BROWSER_MAX_AGE_DAYS
   ```

5. Open your hostname and click **get my browser**.

## Limits and cost

Every limit is in `src/limits.ts`; the day's pages, the maximum age and the counts of live browsers
are the Worker's secrets, with small defaults without them:

| Limit | Value |
| --- | --- |
| A browser | The newest 20 pages and at most 32 MiB of screenshots; 30 pages an hour; one page at a time |
| Lifetime | Deleted, with its rows, a day after its last use, and at its maximum age (`BROWSER_MAX_AGE_DAYS`) however often it is used |
| The whole demo | `BROWSER_PAGES_PER_DAY` pages a day (UTC), then "come back tomorrow"; at most `BROWSER_LIVE_BROWSERS` browsers alive, and `BROWSER_ADDRESS_BROWSERS` from one address |
| Who can make one | A Turnstile check, a cap on browsers an hour, and a cap per address |

It runs on Cloudflare's Workers paid plan. A browser is billed as Durable Object requests and its
stored rows. Each page with a screenshot is two Dynamic Workers on the engine's side, the page and
the renderer (measured: Kitesurf loads each without an id), so the day's page budget bounds them. See
Cloudflare's [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)
and [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/pricing/) pricing for the
rates.

The engine refuses private and local addresses, and a page's own requests to them. Use it for pages
you would let a browser open, not to contain hostile code.

## On a machine you own

The same with Hermitbox on your own Linux host, where the browser is Chromium in a sandbox:

```ts
import { Hermitbox } from 'hermitbox'

const box = await new Hermitbox().sandbox()
const png = await box.browser.screenshot('https://example.com')
await box.sleep() // compute stops, the files stay
```

See [Browser and desktop](../guides/browser-and-desktop.md) for the browser a sandbox gets.
