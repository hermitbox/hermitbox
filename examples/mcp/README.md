<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# An MCP URL with a Hermitbox sandbox behind it

An MCP URL for any agent, with a Hermitbox sandbox behind it that sleeps between calls.

One click on the page makes a URL (`…/u/<secret>/mcp`) and a sandbox on a Hermitbox host. Add the
URL to Claude, Cursor, VS Code or any client that speaks MCP over HTTP, and your agent runs
commands there, reads and writes its files, serves a port at a public address, snapshots it and
forks it. The page beside the URL shows each call as it happens. When no call has used the
sandbox for a minute, Hermitbox puts it to sleep; the next command wakes it with its files, and
the page shows how long that took.

[The showcase](../../docs/showcases/get-your-own-mcp-url.md) says who it is for and builds it on
your own server.

## How it works

| The piece                 | Where it lives                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The MCP server            | Hermitbox's own: `mcpServer` from the CLI's `cli/src/mcp-tools.ts`, the server `hermitbox mcp` runs, with its tools, names and answers. `src/visitor.ts` serves it over the MCP SDK's stateless Streamable HTTP transport, one server per request, as `hermitbox mcp --http` does.                                                                                                                                                           |
| One URL                   | `src/visitor.ts`: a Durable Object named by a SHA-256 of the URL's secret, so the secret is kept nowhere but in the URL. It makes the URL's first sandbox, keeps the ids of its sandboxes and snapshots and the page's lines, and sends each line to the page over a WebSocket.                                                                                                                                                              |
| Only this URL's sandboxes | `src/scope.ts`: the `fetch` the SDK client under the MCP server is given. A sandbox from another URL is not found. A new one or a fork is made as the demo makes them: the demo's image, one unit, no internet, the URL's labels, Hermitbox's `idle` timer and a `ttl`. Asking for another image, a template, the internet or more units is refused by name. Changing a sandbox's network or lifetime, and reading the project, are refused. |
| Sleep and wake            | Hermitbox's `idle` timer puts a sandbox to sleep after a minute without a call. A command wakes it (the SDK's lookup sends `wake`), and `scope.ts` times that wake for the page. Files are read and written while it sleeps without waking it. After ten minutes asleep the URL's alarm rests it (`POST /v1/sandboxes/<id>/rest`): its files go to the host's store and its place on the host is freed; the next call brings them back.      |
| The limits                | `src/gate.ts`, one Durable Object: URLs per address an hour and in all, URLs kept, and sandboxes awake at once. A sandbox awake holds a lease its URL renews on each call; a wake past the cap is refused with the seconds until one sleeps.                                                                                                                                                                                                 |
| The page                  | `public/`: the first screen, then the URL with one-click installs for Cursor and VS Code, the Claude Code command, a config file entry and a prompt, beside the sandbox's state, its last wake time and the agent's calls.                                                                                                                                                                                                                   |

The Worker holds the Hermitbox key. The page and the agent see sandbox ids, files, output and
port addresses, never the key.

## The tools

The agent sees Hermitbox's MCP tools, as `hermitbox mcp` serves them: `sandbox_run`,
`sandbox_start`, `sandbox_read`, `sandbox_write`, `sandbox_list_files`, `sandbox_search`,
`sandbox_expose`, `sandbox_snapshot`, `sandbox_fork`, `sandbox_sleep`, `sandbox_wake`,
`sandbox_create`, `sandbox_delete`, `sandbox_get`, `sandbox_list`, `sandbox_browser` and
`project_usage`. The server's instructions name the URL's sandbox, so the agent passes its id.
`project_usage` is refused here, since one project serves every URL, and `sandbox_browser` is
refused by the host, whose sandboxes have no browser.

## Limits

A sandbox runs `node:24.22.1-bookworm-slim` (Debian with Node.js 24) with one unit (512 MiB of
memory on a host with the default unit) and no internet. A URL holds 2 sandboxes at once, forks
included. A port answers while its sandbox is awake. Everything is deleted a day after the URL's
last call, and a week after it was made however often it is used. The demo gives 5 URLs an hour to
one address and 40 in all, keeps 50, and keeps 2 sandboxes awake at once. Each comes from a Worker
variable or secret (`src/limits.ts`, `MCP_AWAKE` and the rest), with these small defaults without
them.

## Run it

You need Hermitbox on a Linux server the Worker can reach (the server preset:
`curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=<api host> sh`), and a Cloudflare account.
From this directory:

```sh
bun install
cp .dev.vars.example .dev.vars   # your host's API URL and key; Turnstile's test keys
bun run dev                      # http://localhost:8787
```

To host it, put your host's API URL in `HERMITBOX_API_URL` in `wrangler.toml`, your hostname in
`routes`, and your Turnstile widget's site key in `TURNSTILE_SITE_KEY`, then:

```sh
bunx wrangler secret put HERMITBOX_API_KEY
bunx wrangler secret put TURNSTILE_SECRET
bun run deploy
```

`bun test` runs the example's tests.
