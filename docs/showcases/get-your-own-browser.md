---
title: Get your own browser
description: A Chromium of your own in a Hermitbox sandbox, live in the page, that sleeps with its memory when you leave and wakes with every tab as you left it.
agent: >-
  Read https://docs.hermitbox.dev/showcases/get-your-own-browser/ and set up the browser example
  from hermitbox/hermitbox's examples/browser in my Cloudflare account, against my Hermitbox host.
  Ask me for the hostname to use, and put the Hermitbox key and the Turnstile secret in Worker
  secrets with wrangler, never in a file. Then open it and get a browser.
---

# Get your own browser

Some work needs a real browser that someone can see and steer: a person checks what an agent did
on a site, signs in to something once for an agent to use, or tries a page on a browser that isn't
their own. A browser in a sandbox does that without lending anyone your machine, and it keeps its
tabs, cookies and sign-ins for the next visit.

Here each visitor gets Chromium in a Hermitbox sandbox of their own, shown live in the page. They
scroll, click, type, open tabs and go back and forward as in any browser. When they close the
page, Hermitbox puts the sandbox to sleep with its memory, so its CPU goes back to the host and
nothing is lost. When they come back it wakes as it was, every tab in place, and the page says how
long that took.

[Try it first](https://browser.hermitbox.dev): click **get my browser**, open a site, close the
tab, come back. On a phone, drag to scroll, tap to click, and **keys** opens your keyboard. A demo
browser ends a day after your last visit, and two days after it was made however often you use
it. The one you build below has the limits you give it.

## What runs where

| Part | Where |
| --- | --- |
| The browser | A container sandbox on your Hermitbox host from the template `browser-demo`: Hermitbox's built-in `browser` template, Chromium behind the sandbox agent's DevTools access, its profile kept in the sandbox's files |
| Each visitor's browser | A Durable Object. It makes the sandbox through the public API, wakes or starts it when the page opens, opens Chromium's DevTools socket through the host's edge, and puts the sandbox to sleep 20 seconds after the page closes, or after 10 minutes untouched |
| The screen | Chromium's own screencast: the tab in front sends a JPEG each time it draws, at the page's size and pixel density, and the object passes each one to the page over a WebSocket |
| Input | The page sends clicks, the wheel, touches and keys; the object turns them into DevTools input events. On a phone Chromium gets a phone's screen and user agent, so sites send their phone layout |
| The limits | One more Durable Object: browsers in the host's memory at once, browsers kept, browsers an hour and per address |

The Worker holds the Hermitbox key. The page sees frames, tab titles and addresses, never the key
or the DevTools address.

A sleeping browser stays in the host's memory, so its wake is a resume. When the host has no room
for one more, the browser asleep the longest is stopped instead: its files stay, cookies and
sign-ins included, and on its next visit it starts again and opens the tabs it had, a little more
slowly. On the demo's host a browser asleep in memory shows its tab again about 1.6 seconds after
the page opens, and one that was stopped about 4 seconds after. Only when every browser in memory is in use is a visitor told the demo is full.

## Build it

You need a Cloudflare account (the Workers Paid plan, for Durable Objects) and Hermitbox on a
Linux server the Worker can reach.

1. Install Hermitbox on the server as root, with the hostname its API will answer on
   ([Hermitbox on a server](../hosting/server.md) has the details), and let sleeping sandboxes keep
   their memory. Keep the API URL and project key it prints:

   ```sh
   curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=<api host> sh
   echo 'HERMITBOX_SUSPEND="on"' | sudo tee -a /etc/hermitbox/control.env
   sudo systemctl restart hermitbox-control
   hermitbox doctor
   ```

2. Get the example on your own machine and make its template on the host:

   ```sh
   hermitbox example browser
   cd browser
   bun install
   export HERMITBOX_API_URL=<api url> HERMITBOX_API_KEY=<key>
   hermitbox template create browser
   bun host/template.ts
   ```

3. In `wrangler.toml`, put your hostname in `routes`, your host's API URL in `HERMITBOX_API_URL`,
   and the site key of a Turnstile widget for your hostname in `TURNSTILE_SITE_KEY`. Give the
   Worker its secrets and deploy:

   ```sh
   bunx wrangler secret put HERMITBOX_API_KEY
   bunx wrangler secret put TURNSTILE_SECRET
   bunx wrangler deploy
   ```

4. Open your hostname and click **get my browser**.

To try it first on your own machine, copy `.dev.vars.example` to `.dev.vars`, add your key
(Turnstile's test keys are there already), and run `bunx wrangler dev`.

## Limits

Each limit is a Worker secret, and the default in `src/limits.ts` holds without one.

| Secret | Default | What it limits |
| --- | --- | --- |
| `BROWSER_LIVE_BROWSERS` | 2 | Browsers in the host's memory at once, awake or asleep |
| `BROWSER_KEPT_BROWSERS` | 10 | Browsers kept at once, most of them stopped, holding only their files |
| `BROWSER_ADDRESS_BROWSERS` | 2 | Browsers kept at once from one address |
| `BROWSER_MAX_AGE_DAYS` | 2 | Days a browser lives from when it was made, however often it is used |
| `BROWSER_UNITS` | 1 | The host's units each browser is made with |

A browser also ends a day after its last visit, a page holds at most 8 tabs, and making one needs
a Turnstile check, with caps on browsers an hour overall and per address.

Chromium with a page or two open uses about 260 MiB of memory. Measure your host the way the demo
did: make browser-sized sandboxes until the host refuses one, and set `BROWSER_LIVE_BROWSERS` to
that count. A unit is 512 MiB unless the host sets `HERMITBOX_UNIT_MEMORY_MB`.

## What it costs

Cloudflare bills the Worker and the Durable Objects on your account, at
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/). The browsers run on
your own server; one that sleeps holds memory and no CPU, and one that was stopped holds only its
files. Hermitbox adds nothing.

The sandboxes reach the internet, as a browser must. Hermitbox refuses their connections to the
host's own addresses and to link-local and cloud metadata addresses
([threat model](../reference/threat-model.md)).

The code is [examples/browser](https://github.com/hermitbox/hermitbox/tree/main/examples/browser).
