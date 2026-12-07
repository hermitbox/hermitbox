# A browser in a Worker

A Worker that loads a web page and returns its text or a screenshot.

A Cloudflare Worker that loads one web page at a time and hands back its text or a screenshot,
with [Kitesurf](https://github.com/cloudflare/kitesurf) as its browser engine. It is for a
Worker that needs a page read or rendered but has no room for a browser itself, such as the box
demo's Linux, whose whole guest is 64 MiB. That Worker calls this one through a service binding.

Kitesurf is Cloudflare's browser engine: Rust compiled to WebAssembly, running on the Workers
runtime. It parses HTML, applies CSS, runs a page's JavaScript and paints it, with no Chromium.
Upstream calls it experimental. This Worker runs Kitesurf's own Worker build, unmodified, and adds
only the small API below in front of it.

## The API

One endpoint, `POST /`, with the shared secret as a bearer token:

```sh
curl -s https://hermitbox-browser.<your subdomain>.workers.dev/ \
  -H "authorization: Bearer $BROWSER_SECRET" \
  -d '{"url":"https://example.com/"}'
# {"url":"https://example.com/","title":"Example Domain","text":"This domain is for ...","truncated":false}

curl -s https://hermitbox-browser.<your subdomain>.workers.dev/ \
  -H "authorization: Bearer $BROWSER_SECRET" \
  -d '{"url":"https://example.com/","screenshot":true}' -o page.png
```

| Request                                                | Answer                                                                                                |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `{"url"}`                                              | `200` JSON: the page's `title` and `text` (`document.body.innerText`, cut at 1 MiB, with `truncated`) |
| `{"url", "screenshot": true}`                          | `200` `image/png`, 1280×720                                                                           |
| No secret, or the wrong one                            | `401`                                                                                                 |
| An address that isn't public http or https             | `422`, saying why                                                                                     |
| A page that takes longer than `PAGE_TIMEOUT_MS` (15 s) | `504`                                                                                                 |
| A page that fails to load                              | `502`, with the engine's reason                                                                       |

Each request opens a page, answers, and closes it; nothing is kept between requests. Every other
path answers `404`: the engine's own CDP endpoint, its DevTools and its font files are never
served, so the public URL is this API alone.

## What it refuses

- **Private addresses.** `src/address.ts` refuses loopback, private, link-local, shared, multicast
  and reserved IPv4 and IPv6 literals however they are written (`http://2130706433/` is
  `127.0.0.1`), IPv4-mapped and NAT64 IPv6, and local-only names (`localhost`, `.local`,
  `.internal`, `.home.arpa`, a name without a dot). It can't see what a public name resolves to.
  Kitesurf refuses the rest itself: a page's own requests and its redirects to an internal
  address. On Cloudflare a Worker's fetch reaches no private network at all.
- **Anyone without the secret.** Set `BROWSER_SECRET`; without it every request is refused.
- **Long pages.** Each request has `PAGE_TIMEOUT_MS` to finish.

Kitesurf's isolation is the Workers runtime's: each page runs its JavaScript in a Dynamic Worker,
an isolate of its own, through the `LOADER` binding. Upstream warns that a local workerd is not a
hardened sandbox; on Cloudflare the pages run in Cloudflare's isolates. Use it for pages you
would let a browser open, not to contain hostile code.

## Run it yourself

You need Docker (to fetch Kitesurf's build from its image) and Bun.

```sh
bun install
bun run fetch                      # Kitesurf 2026.12.3's Worker build into vendor/
printf 'BROWSER_SECRET=dev-only-secret\n' > .dev.vars
bunx wrangler dev --var PAGE_TIMEOUT_MS:4000   # http://localhost:8787, a short deadline for the tests
BROWSER_WORKER_URL=http://localhost:8787 BROWSER_SECRET=dev-only-secret bun test
```

To deploy it to your account:

1. Kitesurf runs each page in a Dynamic Worker, which needs the
   [Workers Paid plan](https://developers.cloudflare.com/dynamic-workers/pricing/).
2. `bunx wrangler deploy`
3. `bunx wrangler secret put BROWSER_SECRET`, with the secret the calling Worker sends.

The Worker uploads 34,960 KiB, 10,703 KiB gzipped, within the Worker size limit.

## Memory

Cloudflare gives each isolate 128 MB, WebAssembly included. Kitesurf's engine is 31 MB of
WebAssembly. Under `wrangler dev` on one development host, the workerd process that runs it held
249 MiB before the first page, 330 MiB after one page's text and 429 MiB after its first
screenshot, and settled between 500 and 550 MiB over 20 pages (five real sites, text and
screenshot each, twice), with a 579 MiB peak. Those are a whole process's figures: the engine's
isolate, each page's isolate and the runtime, with no way to split them there. Whether the
engine's own isolate stays within 128 MB shows on Cloudflare, in the Worker's metrics, as
`Exceeded Memory` if it doesn't.

## Files

| File                        | What it is                                                                                                                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/worker.ts`             | The Worker: the API, its secret and deadline, and a CDP client for the engine in the same isolate. Its default export extends Kitesurf's engine entrypoint and re-exports the entrypoints the engine reaches through `ctx.exports`. |
| `src/address.ts`            | Which page addresses are allowed, and why the others aren't.                                                                                                                                                                        |
| `src/kitesurf-engine.d.ts`  | Types for the parts of Kitesurf's build the Worker uses.                                                                                                                                                                            |
| `scripts/fetch-kitesurf.sh` | Fetches Kitesurf's Worker build, fonts and scene host from the image pinned by digest, with its LICENSE and NOTICE checked by SHA-256.                                                                                              |
| `wrangler.jsonc`            | The Worker `hermitbox-browser`, its engine bindings and its assets, which only the engine reads.                                                                                                                                    |
| `test/`                     | The address policy, and the Worker itself under `wrangler dev`.                                                                                                                                                                     |

## Licences

This example is Apache-2.0. Kitesurf 2026.12.3 is Apache-2.0, and builds in Stylo (MPL-2.0),
Blitz, Parley, Vello, Kurbo, Peniko and Krilla (MIT OR Apache-2.0), Boa (Unlicense OR MIT) and
the Noto fonts (OFL-1.1); `vendor/NOTICE` lists them. Its source is tag 2026.12.3, commit
`df8f5bbd21fde8f606eff4b034f6f13632a5f678`, of https://github.com/cloudflare/kitesurf.
