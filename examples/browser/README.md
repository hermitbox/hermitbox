# Get your own browser

A web browser per visitor in a Durable Object, its pages kept in SQLite.

Live at [browser.hermitbox.dev](https://browser.hermitbox.dev): click **get my browser**, type an address,
watch the page load, and come back later to find your pages.
[The showcase](https://github.com/hermitbox/hermitbox/blob/main/docs/showcases/get-your-own-browser.md)
rebuilds it in your own Cloudflare account.

## How it works

| The piece | Where it lives |
| --- | --- |
| The page, Turnstile, the routes | `src/worker.ts`, `public/` |
| One browser per visitor: its deadlines, one page at a time | `src/browser.ts`, a Durable Object |
| The pages it keeps: address, time, outcome, the screenshot as rows | `src/pages.ts`, in the object's SQLite |
| The call to the engine | `src/engine.ts`, over the `ENGINE` service binding with `BROWSER_SECRET` |
| The caps across visitors, the day's page budget | `src/gate.ts`, one Durable Object |
| Every limit | `src/limits.ts` |

The engine is [examples/browser-worker](../browser-worker): Kitesurf, Cloudflare's browser engine
compiled to WebAssembly, behind a small API. Each page with a screenshot is two Dynamic Workers on
its side, the page and the renderer, so the day's page budget bounds them too.

## Limits

A browser keeps its newest 20 pages and at most 32 MiB of screenshots, loads 30 pages an hour, one
at a time, and is deleted a day after its last use (opening it or loading a page), and at its
maximum age however often it is used. Making one needs a Turnstile check, and one Durable Object
(`src/gate.ts`) caps how many browsers the demo makes in an hour, how many one address may make,
how many are alive at once, overall and from one address, and how many pages the whole demo loads
in a day (UTC); past that a page is told to come back tomorrow. The day's pages, the maximum age and
the two counts of live browsers come from the Worker's secrets `BROWSER_PAGES_PER_DAY`,
`BROWSER_MAX_AGE_DAYS`, `BROWSER_LIVE_BROWSERS` and `BROWSER_ADDRESS_BROWSERS`, with small defaults
without them; each refusal says which limit it met. A page that fails still counts: it used the
engine.

## Run it

```sh
bun install
cp .dev.vars.example .dev.vars   # Turnstile's test keys, which always pass
bunx wrangler dev
```

`wrangler dev` reaches the engine only when it runs too (`wrangler dev` in
`examples/browser-worker`) and both have the same `BROWSER_SECRET` in `.dev.vars`; without it, a
page answers that the demo has no engine. `bun run check` typechecks and runs the tests.
