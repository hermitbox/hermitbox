<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# A preview from git push

A Git remote that answers each push with a link to your app running in a Hermitbox sandbox.

Live at [push.hermitbox.dev](https://push.hermitbox.dev). How it works, and how to build it in your
own Cloudflare account, is the showcase
[Get a preview from git push](https://docs.hermitbox.dev/showcases/get-a-preview-from-git-push/).

Push a repository to `https://push.hermitbox.dev/<name>` and the push prints a link to the app
running in a Hermitbox sandbox. The next push forks the last preview and gets its own link.

Everyone who opens a link in a browser gets their own running copy of the app, with its data as the
push left it: the page opens on the shared preview, a person check runs in it (Turnstile, shown only
when Cloudflare asks for an interaction), and the page switches to the visitor's copy once it is
made. Link previewers and crawlers, which run no JavaScript, never get one. What they change stays theirs. A copy stops after a few minutes without a request, starts again
on the next one, and is deleted a day after its owner's last visit. "Pass on this moment" saves a
copy as it is into a new link, and everyone who opens that link gets their own copy of that moment.
When every copy allowed is running, a visitor gets the shared preview and a sentence saying why.

Every copy starts from the same snapshot, so a secret the app made on its first start, such as a
session key, is the same in every copy. An app that should keep visitors apart makes its keys when
each copy starts, or per request.

```
git push ──▶ Worker ──▶ Artifacts (the repository)
                │
                ├── Remote, a Durable Object per name: confirmed, versions, one push at a time, the end
                ├── Gate, one Durable Object: pushes per address an hour, and a month in all
                └── Hermitbox host: a container sandbox per version, forked from the last

<name>-v<n>.push.hermitbox.dev ──▶ the same Worker ──▶ the visitor's own copy at the host's edge
                                                     (or that version's shared sandbox)
```

- **The push** (`src/git.ts`). The Worker reads the ref updates at the head of the receive-pack
  request (`src/pkt.ts`), refuses a push that is too big, makes no branch or passes a limit, and
  waits for a first push's person check. Then it hands the request to Artifacts with a short-lived
  write token, reads the commit's files back through the binding and keeps Artifacts' answer for
  the end. Progress goes to Git on side band 2, so it shows as `remote:` lines.
- **The stack** (`src/infer.ts`). Hermitbox's CLI decides how to run the commit, with the same
  `inferRepository` that `hermitbox template from` runs. The Worker writes the files to its
  in-memory `/tmp` and gives the CLI the few calls of Bun's file API it uses. One choice is the
  demo's: a Next.js app whose scripts run `next build` and `next start` is built and served as in
  production, since its dev server needs more memory than a visitor's copy has; when the build
  fails, the dev server runs instead.
- **The preview** (`src/preview.ts`). A first push makes a container sandbox from the stack's image,
  writes the files, installs and starts the app. Its entrypoint waits until `/data/.push/built`
  holds this push's commit, then runs `/data/.push/start.sh`. A later push snapshots the last
  preview and forks it with the new commit in its environment, so `node_modules` and `.venv` come
  with it; a commit that now runs in another image gets a fresh sandbox instead. Sandboxes reach
  package registries and Google Fonts (which a Next.js build downloads) only.
- **The address** (`src/worker.ts`, `src/proxy.ts`). A preview host sends each request to the
  visitor's copy or its version's sandbox. A preview, like a copy, is stopped by the remote's alarm
  after five minutes without a request (files kept, memory freed) and started on the next request
  when fewer than `PUSH_LIVE` previews run; otherwise that request gets a page saying all of them
  are in use. The Worker holds a GET for up to a minute while the app starts listening again. A visit moves the remote's end to a day later.
- **The copies** (`src/copies.ts`, `src/visitor.ts`). After a push the Worker snapshots the new
  preview and forks a few copies of it, stopped, ahead of visitors. A browser opening a page without
  a copy gets the shared preview, a cookie on that preview host alone, and a person check in the
  bar; its token goes to `/.hermitbox/copy`, which starts one of those copies or forks a fresh one,
  and the page reloads into it. A copy's pages carry a bar with two buttons, which post to
  `/.hermitbox/moment` and `/.hermitbox/start-over`; the Worker answers those paths itself. The check runs in a frame of the Worker's own page, `/.hermitbox/check`, so an app's Content-Security-Policy doesn't block it. A moment's link,
  `/.hermitbox/moment/<id>`, forks that moment's snapshot for each visitor. The remote's alarm stops
  a copy nobody used for the idle time, which frees its memory and keeps its files.
- **The end** (`src/remote.ts`). A remote's alarm deletes its sandboxes, then its repository, then
  itself, a day after its last push or visit and a week after its first push at most.

Every limit is a Worker variable with a small default in `src/limits.ts`; the showcase lists them.

## Run it

You need [Bun](https://bun.sh) and a Cloudflare Workers Paid account (for Artifacts, Workers, and Durable Objects).

### Preset 1: Cloudflare only (`wrangler.cloudflare.jsonc`, no Linux server)

Every preview and visitor copy runs inside a `HermitboxContainer` Durable Object using [Cloudflare Containers](https://developers.cloudflare.com/containers/) and an R2 `SNAPSHOTS` bucket (`wrangler.cloudflare.jsonc` and `Dockerfile`, leaving `wrangler.toml` for the Linux host). `/data` (the app, `node_modules`, `.venv`, and local SQLite state) is archived to R2 when a container stops or sleeps and restored on the next start or wake, while Node, Wrangler, and Python come baked into `Dockerfile` (other languages are refused unless added there).

Each preview (`https://<name>-v<n>.<host>`) needs its own subdomain origin for browser isolation and root-relative asset URLs (such as `/src/main.js` and Vite's client script). Because `.workers.dev` has no wildcard subdomains, `wrangler.cloudflare.jsonc` sets `"workers_dev": false` and `worker.ts` refuses `.workers.dev` hosts: set your Cloudflare domain in `routes` (`<host>` and `*.<host>/*`, with a proxied `*.<host>` DNS record; the Custom Domain route on `<host>` brings a certificate for `<host>` and `*.<host>`, active a minute or two after the first deploy) and `PUSH_HOST`, your Turnstile widget's site key in `TURNSTILE_SITE_KEY`, create the `hermitbox-push-snapshots` R2 bucket, and deploy:

```sh
bun install
bunx wrangler r2 bucket create hermitbox-push-snapshots
bunx wrangler secret put TURNSTILE_SECRET --config wrangler.cloudflare.jsonc
bun run deploy:cloudflare
```

Use `bun run dev:cloudflare` for local development with `.dev.vars` (`TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` test keys, and `PUSH_HOST="localhost:8787"` so local previews answer on `http://<name>-v1.localhost:8787`; no `HERMITBOX_API_URL` required). To remove a deployed Preset 1 worker and stop its Container application from billing:

```sh
bunx wrangler delete --config wrangler.cloudflare.jsonc
bunx wrangler containers list
bunx wrangler containers delete <container-app-id>
bunx wrangler r2 bucket delete hermitbox-push-snapshots
```

Deleting the Worker also removes its routes, the Custom Domain and its certificate. Cloudflare refuses to delete an R2 bucket that still holds objects, so delete the objects in `hermitbox-push-snapshots` first, and delete the `*.<host>` DNS record you added by hand.

### Preset 2: Linux host (`wrangler.toml`, used by `push.hermitbox.dev`)

Point the Worker at a Hermitbox host it can reach by setting its API URL and a project key in `.dev.vars` (or Worker secrets for production), then push any repository to the local remote from another terminal:

```sh
bun install
cp .dev.vars.example .dev.vars
bun run dev
```

```sh
git push http://localhost:8787/my-app main
```

`bun test` runs the tests and `bun run check` the typecheck.
