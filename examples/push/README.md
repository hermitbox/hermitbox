<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# A preview from git push

A Git remote that answers each push with a link to your app running in a Hermitbox sandbox.

Live at [push.hermitbox.dev](https://push.hermitbox.dev). How it works, and how to build it in your
own Cloudflare account, is the showcase
[Get a preview from git push](https://docs.hermitbox.dev/showcases/get-a-preview-from-git-push/).

Push a repository to `https://push.hermitbox.dev/<name>` and the push prints a link to the app
running in a Hermitbox sandbox. The next push forks the last preview and gets its own link. A
preview sleeps when nobody visits and wakes on the next request.

```
git push ──▶ Worker ──▶ Artifacts (the repository)
                │
                ├── Remote, a Durable Object per name: confirmed, versions, one push at a time, the end
                ├── Gate, one Durable Object: pushes per address an hour, and a month in all
                └── Hermitbox host: a container sandbox per version, forked from the last

<name>-v<n>.push.hermitbox.dev ──▶ the same Worker ──▶ that version's sandbox at the host's edge
```

- **The push** (`src/git.ts`). The Worker reads the ref updates at the head of the receive-pack
  request (`src/pkt.ts`), refuses a push that is too big, makes no branch or passes a limit, and
  waits for a first push's person check. Then it hands the request to Artifacts with a short-lived
  write token, reads the commit's files back through the binding and keeps Artifacts' answer for
  the end. Progress goes to Git on side band 2, so it shows as `remote:` lines.
- **The stack** (`src/infer.ts`). Hermitbox's CLI decides how to run the commit, with the same
  `inferRepository` that `hermitbox template from` runs. The Worker writes the files to its
  in-memory `/tmp` and gives the CLI the few calls of Bun's file API it uses.
- **The preview** (`src/preview.ts`). A first push makes a container sandbox from the stack's image,
  writes the files, installs and starts the app. Its entrypoint waits until `/data/.push/built`
  holds this push's commit, then runs `/data/.push/start.sh`. A later push snapshots the last
  preview and forks it with the new commit in its environment, so `node_modules` and `.venv` come
  with it. Sandboxes reach package registries only.
- **The address** (`src/worker.ts`). A preview host sends each request to its version's sandbox. A
  sleeping sandbox wakes on that request, and the Worker holds a GET for up to a minute while the
  app starts listening again. A visit moves the remote's end to a day later.
- **The end** (`src/remote.ts`). A remote's alarm deletes its sandboxes, then its repository, then
  itself, a day after its last push or visit and a week after its first push at most.

Every limit is a Worker variable with a small default in `src/limits.ts`; the showcase lists them.

## Run it

You need [Bun](https://bun.sh) and a Hermitbox host the Worker can reach. Put its API URL and a
project key in `.dev.vars`, then push any repository to the local remote from another terminal:

```sh
bun install
cp .dev.vars.example .dev.vars
bun run dev
```

```sh
git push http://localhost:8787/my-app main
```

`bun test` runs the tests and `bun run check` the typecheck.
