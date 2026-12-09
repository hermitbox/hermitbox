---
title: Get a preview from git push
description: A Git remote that answers every push with a link to the app running, each version at its own address, stopped when nobody visits.
agent: >-
  Read https://docs.hermitbox.dev/showcases/get-a-preview-from-git-push/ and set up the push preview
  example from hermitbox/hermitbox's examples/push in my Cloudflare account. Ask me for the hostname
  to use, and whether the previews run on Cloudflare Containers or on my own Hermitbox server. Put
  the Turnstile secret (and the Hermitbox key, for a server) in Worker secrets with wrangler, never
  in a file. Tell me the push line when it answers.
---

# Get a preview from git push

Someone reviewing a change wants to click through it running. An AI agent that built an app wants to
show the person what it made. A preview usually takes a CI pipeline, a hosting account for each
project and a server per branch that runs all day whether anyone looks or not.

Here a preview is one `git push`. The remote reads the commit, works out how to run it with
Hermitbox's own detection (the one `hermitbox template from` uses), starts it in a Hermitbox sandbox
and prints the link while the push is still open. The first push of a repository
takes under a minute, most of it installing packages. The next push forks the last preview, packages
included, so a small Node app is ready in about 8 s. Every version keeps its own address. A preview
with no visitors stops after five minutes, which frees its memory and keeps its files, and starts
again on the next request when the host has room for it.

[Try it first](https://push.hermitbox.dev): the page gives you a remote name and the push line.
The first push to a name prints a link to open once, so Hermitbox knows a person is pushing. On the demo, a
remote keeps its last three versions, and the remote, its previews and every copy are deleted an
hour after its first push, however much they are used. The one you build below has the limits you give it.

```console
$ git push https://push.hermitbox.dev/quiet-otter-4821 main
remote: hermitbox: a react app on port 5173
remote: forked the last preview in 6.9 s, its packages with it
remote: installed in 5.8 s
remote: started in 2.3 s
remote:
remote: preview  https://quiet-otter-4821-v2.push.hermitbox.dev   ready in 17.8 s
remote: newest   https://quiet-otter-4821.push.hermitbox.dev
```

## Everyone gets their own copy

Open a preview link and the page opens on the version's shared preview while a person check runs
(Turnstile, shown only when Cloudflare asks for a click); a few seconds later it switches to an app
that is yours alone: a copy of that version, with its data as
the push left it (anything the app keeps on disk, such as a SQLite file or uploads). Add rows, delete
everything; the next person who opens the link gets a clean copy, not yours. A bar at the bottom of
each page says so, with two buttons:

- **Pass on this moment** saves your copy as it is now into a new link. Everyone who opens that link
  gets their own copy of your moment, and what they do to it stays theirs.
- **Start over** throws your copy away; the next page is a fresh one.

A copy stops after five minutes without a request, which frees its memory and keeps its files, and
starts again on your next visit. It is deleted with its remote: by default a day after your last
visit, and on the demo an hour after the remote's first push. The remote keeps a few
copies forked and stopped ahead of visitors, so a new visitor waits for a start, not a fork. When
every copy the host allows is running, a visitor gets the version's shared preview and a sentence
saying so.

Every copy starts from one snapshot, so a secret the app made on its first start (a session key, a
random seed in a file) is the same in every copy. An app that must keep visitors apart makes its
keys when each copy starts. A Postgres or Redis the app expects isn't started for it; SQLite and
files carry over.

## What runs where

| Part | Where |
| --- | --- |
| The Git remote | A Cloudflare Worker. It reads the branch a push moves, checks the limits and hands the push to [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/), which stores the repository. |
| Each remote | A Durable Object: whether a person confirmed it, its versions, one push at a time, and when it ends. |
| The limits | One more Durable Object, counting pushes per address an hour and in all a month. |
| The app | A container sandbox on your Hermitbox host, from the image Hermitbox picks for the stack, with only package registries and Google Fonts (which a Next.js build downloads) for egress. A Next.js app is built and served as in production. |
| A preview address | The same Worker, on a wildcard hostname. It sends each request to the visitor's own copy, or to that version's shared sandbox, at the host's edge, starting a stopped copy or preview when there is room. |
| Each visitor's copy | A container sandbox forked from the version's snapshot, labelled `push.demo=copy`, found by a cookie on that preview host alone. |

The Worker holds the Hermitbox key and reads the commit through Artifacts' Workers binding. A visitor
sees the app and nothing of either.

## Use it, or host your own

There are three ways, all with the same Git remote, copies and person check
([`examples/push`](https://github.com/hermitbox/hermitbox/tree/main/examples/push)):

- **Use the hosted one.** Push to [push.hermitbox.dev](https://push.hermitbox.dev):
  `git push https://push.hermitbox.dev/<name> main`. It runs on Cloudflare, as in option A. The
  same Worker on a Linux server answers at [push-linux.hermitbox.dev](https://push-linux.hermitbox.dev).
- **Host it on Cloudflare** (`wrangler.cloudflare.jsonc`): a Cloudflare Workers Paid account and
  nothing else. Previews and copies run in Cloudflare Containers.
- **Host it on your own Linux server** (`wrangler.toml`): the Worker on Cloudflare, the previews
  and copies on Hermitbox on your server.

### Option A: on Cloudflare

The Cloudflare preset runs `HermitboxControl` and `HermitboxContainer` inside the same Worker (`src/worker-cloudflare.ts`), keeping `/v1/*` internal to the Worker. [`Dockerfile`](https://github.com/hermitbox/hermitbox/blob/main/examples/push/Dockerfile) ships Node 24 (including Wrangler support), Python 3 (`venv`), and `sandbox-shim`; `/data` is archived to the `SNAPSHOTS` R2 bucket when a preview or copy stops or sleeps, and requests that need a language not baked into the image are refused by name.

1. Get the example on your own machine and install dependencies:

   ```sh
   git clone https://github.com/hermitbox/hermitbox
   cd hermitbox/examples/push
   bun install
   ```

2. `wrangler.cloudflare.jsonc` holds push.hermitbox.dev's own settings. Put your domain in `PUSH_HOST` and `routes` (`<host>` and `*.<host>/*`), with a proxied `*.<host>` DNS record (`.workers.dev` has no wildcard subdomains and is refused so each preview keeps its own browser origin and root-relative asset URLs). The Custom Domain route on `<host>` brings a certificate for `<host>` and `*.<host>`, active a minute or two after the first deploy. Sign in to Cloudflare (`bunx wrangler login`), create a Turnstile widget for your domain and put its site key in `TURNSTILE_SITE_KEY`, create the `hermitbox-push-snapshots` R2 bucket (`bunx wrangler r2 bucket create hermitbox-push-snapshots`), set `TURNSTILE_SECRET`, and deploy:

   ```sh
   bunx wrangler secret put TURNSTILE_SECRET --config wrangler.cloudflare.jsonc
   bun run deploy:cloudflare
   ```

3. Push a repository to it (or set `PUSH_HOST="localhost:8787"` and Turnstile test keys in `.dev.vars` and run `bun run dev:cloudflare` locally to preview at `http://my-app-v1.localhost:8787`):

   ```sh
   git push https://<host>/my-app main
   ```

   To remove the deploy later without leaving the Container application billing, delete the Worker (`bunx wrangler delete --config wrangler.cloudflare.jsonc`), remove its container app (`bunx wrangler containers list`, then `bunx wrangler containers delete <id>`), empty and remove the R2 bucket (`hermitbox-push-snapshots`; Cloudflare refuses to delete a bucket that still holds objects), and delete the `*.<host>` DNS record. Deleting the Worker removes its routes, the Custom Domain and its certificate.

### Option B: on your own Linux server

You need a Cloudflare account on the Workers Paid plan (Artifacts runs there), a domain on it, and
Hermitbox on a Linux server the Worker can reach.

1. Install Hermitbox on the server as root, with the hostname its API will answer on
   ([Hermitbox on a server](../hosting/server.md) has the details). The server preset gives the
   container tier the previews run on and an address the Worker can reach. Keep the API URL and
   project key it prints:

   ```sh
   curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=<api host> sh
   hermitbox doctor
   ```

2. Get the example on your own machine:

   ```sh
   git clone https://github.com/hermitbox/hermitbox
   cd hermitbox/examples/push
   bun install
   ```

3. `wrangler.toml` holds push-linux.hermitbox.dev's settings. Put your hostname in `PUSH_HOST` and in both `routes` (the host itself and
   `*.` under it), and your host's API URL in `HERMITBOX_API_URL`. A wildcard hostname needs a
   proxied DNS record for `*.<host>`; the Custom Domain route on `<host>` brings a certificate for
   `<host>` and `*.<host>`, active a minute or two after the first deploy.

4. Make a Turnstile widget for your hostname, put its site key in `TURNSTILE_SITE_KEY`, and give the
   Worker its secrets:

   ```sh
   bunx wrangler secret put HERMITBOX_API_KEY
   bunx wrangler secret put TURNSTILE_SECRET
   bunx wrangler deploy
   ```

   Artifacts makes the `hermitbox-push` namespace with the first repository.

5. Push a repository to it:

   ```sh
   git push https://<host>/my-app main
   ```

To try the Linux-host preset locally against a remote Hermitbox server without deploying, copy `.dev.vars.example` to `.dev.vars`, fill in the API URL and key,
run `bun run dev` and push to `http://localhost:8787/my-app`. Previews then answer at
`http://my-app-v1.localhost:8787`.

## Limits

Each limit is a Worker variable or secret, and the default in `src/limits.ts` holds without one.

| Variable | Default | What it limits |
| --- | --- | --- |
| `PUSH_LIVE` | 3 | Previews running at once, every remote together; a stopped one counts only once it starts again |
| `PUSH_PER_ADDRESS` | 3 | Pushes from one address in an hour |
| `PUSH_MONTHLY` | 1000 | Pushes from everyone in a calendar month |
| `PUSH_VERSIONS` | 3 | Versions one remote keeps; the oldest goes first |
| `PUSH_MAX_BYTES` | 16 MiB | The size of one push |
| `PUSH_UNITS` | 2 | Each preview's size, in sandbox units |
| `PUSH_IDLE_S` | 300 | Seconds without a request before a preview stops |
| `PUSH_KEEP_S` | 86400 | Seconds a remote lasts after its last push or visit, a day at most |
| `PUSH_CONFIRM_S` | 180 | Seconds a first push waits for its person to open the link |
| `PUSH_MAX_AGE_S` | 604800 | Seconds a remote lasts from its first push, a week at most |
| `PUSH_COPIES` | 2 | Visitors' copies running at once, every remote together |
| `PUSH_COPY_POOL` | 1 | Copies of a remote's newest version kept forked and stopped ahead of visitors |
| `PUSH_COPIES_PER_ADDRESS` | 5 | Copies one address may make in an hour |
| `PUSH_COPY_UNITS` | 1 | Each copy's size, in sandbox units |
| `PUSH_COPY_IDLE_S` | 300 | Seconds without a request before a copy stops |

On a Linux host, each unit is 512 MiB unless the host sets `HERMITBOX_UNIT_MEMORY_MB`, and stopped
copies may add up to four times host memory unless `HERMITBOX_MEMORY_OVERCOMMIT` is set. On the
Cloudflare Containers preset, unit counts map onto Cloudflare's fixed container instance sizes
(`standard-1` for 2-unit previews, `basic` for 1-unit copies), and stopped state lives in R2 rather
than host memory.

A preview is made from at most 1000 files and folders. Pushes that make no branch, such as a tag or
a delete, are refused, and the remote serves no fetches.

## What it costs

Cloudflare bills the Worker, the Durable Objects and Artifacts (and, on the Cloudflare preset,
[Cloudflare Containers](https://developers.cloudflare.com/containers/) and R2) on your account, at
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and
[Artifacts pricing](https://developers.cloudflare.com/artifacts/platform/pricing/). A push is a few
Artifacts operations plus one for every hundred files it reads, so `PUSH_MONTHLY` bounds the month.
On the Cloudflare preset, `PUSH_LIVE` and `PUSH_COPIES` bound how many containers run at once, and a
stopped preview or copy is billed only for its files in R2.
On the Linux-host preset, sandboxes run on your own server; one that sleeps holds its disk and no CPU.
Hermitbox adds nothing.

The code is [examples/push](https://github.com/hermitbox/hermitbox/tree/main/examples/push).
