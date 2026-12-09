<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Get your own browser

Your own Chromium in a Hermitbox sandbox, live in the page; it sleeps when you leave.

One click on the page makes a sandbox on a Hermitbox host with Chromium in it, and the page shows
that browser as it draws: scroll, click links, type into fields, open tabs, go back and forward,
type an address. Close the tab and the sandbox goes to sleep with its memory; come back and it
wakes with every tab where you left it, and the page says how long the wake took. It works on a
phone too: a drag scrolls, a tap clicks, and **keys** opens the phone's keyboard.

[The showcase](../../docs/showcases/get-your-own-browser.md) says who it is for and builds it on
your own server.

## How it works

| The piece                | Where it lives                                                                                                                                                                                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The browser              | A sandbox from the template `browser-demo`: Hermitbox's built-in `browser` template, Chromium behind the sandbox agent's DevTools access, with its profile kept in `/data` so cookies outlive a stop (`host/template.ts`)                                                           |
| One browser per visitor  | `src/browser.ts`, a Durable Object: makes the sandbox, wakes or starts it when the page opens, puts it to sleep 20 seconds after the page closes or after 10 minutes untouched, and deletes it a day after its last use                                                             |
| The screen and the input | `src/session.ts` and `src/input.ts`: the object opens Chromium's DevTools socket through the host's edge (`src/hermitbox.ts`), sends the page the tab's screencast frames, and turns the page's clicks, wheel, touches and keys into DevTools input events                          |
| The tabs                 | `src/session.ts`: the tabs and the one in front, kept in the object, so a browser that was stopped opens them again                                                                                                                                                                 |
| Room on the host         | `src/gate.ts`, one Durable Object: how many browsers are in the host's memory at once, awake or asleep, how many are kept, how many one address makes and keeps. When memory is full it stops the browser asleep the longest; it keeps its files and starts again on its next visit |
| The page                 | `public/`: the first screen, then the bar, the tabs, the line that says how the browser came back and in how long, and the screen                                                                                                                                                   |
| Every limit              | `src/limits.ts`                                                                                                                                                                                                                                                                     |

The Worker holds the Hermitbox key. The page sees frames, tab titles and addresses, never the key
or the DevTools address.

## Run it

You need Hermitbox on a Linux server the Worker can reach (the server preset:
`curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=<api host> sh`) with `HERMITBOX_SUSPEND="on"`
in `/etc/hermitbox/control.env`, so a sleeping browser keeps its memory, and a Cloudflare account.
From this directory:

```sh
bun install
export HERMITBOX_API_URL=<api url> HERMITBOX_API_KEY=<key>
hermitbox template create browser && bun host/template.ts  # once per host
cp .dev.vars.example .dev.vars   # Turnstile's test keys; add HERMITBOX_API_KEY
bunx wrangler dev
```

To host it, put your host's API URL in `HERMITBOX_API_URL` and your hostname in `routes` in
`wrangler.toml`, then `bunx wrangler secret put HERMITBOX_API_KEY` and `TURNSTILE_SECRET`, and
`bunx wrangler deploy`. `bun run check` typechecks and runs the tests.
