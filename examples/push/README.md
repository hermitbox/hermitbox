<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# A preview from git push

Push an app and get a link to it running. Everyone who opens the link gets a private copy.

```sh
git push https://push.hermitbox.dev/<name> main
```

Node or Python apps · gone an hour after the first push ·
[how it works](https://docs.hermitbox.dev/showcases/get-a-preview-from-git-push/)

## What you get

- The push prints a link to your app, running in a Hermitbox sandbox.
- Each visitor gets a private copy, with the data as the push left it.
- A copy sleeps after a few minutes without a request and wakes on the next one, files kept.
- Share saves a copy as it is now into a new link.
- The next push gets its own link.

It runs in two places: [push.hermitbox.dev](https://push.hermitbox.dev) on Cloudflare alone, and
[push-linux.hermitbox.dev](https://push-linux.hermitbox.dev) with the sandboxes on a Linux server.
Both setups are below.

## How it works

The page opens on the shared preview while a person check runs (Turnstile, shown only when
Cloudflare asks for a click), then switches to the visitor's copy. Link previewers and crawlers run
no JavaScript, so they never get one. When every copy allowed is running, a visitor stays on the
shared preview and the bar says why.

Every copy starts from the same snapshot, so a secret the app made on its first start, such as a
session key, is the same in every copy. An app that should keep visitors apart makes its keys when
each copy starts, or per request.

```
git push ──▶ Worker ──▶ Artifacts (the repository)
                │
                ├── Remote, a Durable Object per name: confirmed, versions, one push at a time, the end
                ├── Gate, one Durable Object: pushes per address an hour, and a month in all
                └── Hermitbox: a container sandbox per version, forked from the last
                    (in Cloudflare Containers, or on your Linux server)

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

## Run it yourself

You need [Bun](https://bun.sh) and a Cloudflare Workers Paid account (Artifacts, Workers and Durable
Objects run there) to host it.

### Host it on Cloudflare (`wrangler.cloudflare.jsonc`)

No server of your own: previews and copies run in Cloudflare Containers (`Dockerfile`: Node, Python
and Wrangler), and `/data` is saved to the R2 bucket `hermitbox-push-snapshots` when one stops. This
is what push.hermitbox.dev runs, and the file holds its settings. Put your domain in `routes` and
`PUSH_HOST`, your Turnstile widget's site key in `TURNSTILE_SITE_KEY`, and add a proxied `*.<host>`
DNS record. The Custom Domain route brings a certificate for `<host>` and `*.<host>`.

```sh
bun install
bunx wrangler r2 bucket create hermitbox-push-snapshots
bunx wrangler secret put TURNSTILE_SECRET --config wrangler.cloudflare.jsonc
bun run deploy:cloudflare
```

`PUSH_LIVE` and `PUSH_COPIES` in the file bound how many containers run at once. For local
development, `bun run dev:cloudflare` with `PUSH_HOST="localhost:8787"` and Turnstile's test keys in
`.dev.vars` answers previews on `http://<name>-v1.localhost:8787`.

To remove it, delete the Worker (its routes, Custom Domain and certificate go with it), its Container
application, the bucket's objects and then the bucket, and the `*.<host>` DNS record:

```sh
bunx wrangler delete --config wrangler.cloudflare.jsonc
bunx wrangler containers list
bunx wrangler containers delete <container-app-id>
bunx wrangler r2 bucket delete hermitbox-push-snapshots
```

### Host it on your own Linux server (`wrangler.toml`)

The Worker on Cloudflare, the previews and copies on Hermitbox on your server, as
push-linux.hermitbox.dev runs. Install Hermitbox with the server preset
(`curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=<api host> sh`), then put your host's API URL in
`HERMITBOX_API_URL`, your domain in `routes` and `PUSH_HOST`, and your Turnstile site key in
`TURNSTILE_SITE_KEY`:

```sh
bun install
bunx wrangler secret put HERMITBOX_API_KEY
bunx wrangler secret put TURNSTILE_SECRET
bunx wrangler deploy
```

To try it locally against your server, copy `.dev.vars.example` to `.dev.vars` with the API URL and
key, run `bun run dev`, and push from another terminal:

```sh
git push http://localhost:8787/my-app main
```

`bun test` runs the tests and `bun run check` the typecheck.
