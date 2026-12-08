---
title: Get your own AI app builder
description: A page where someone says what app they want and an agent builds it in a sandbox of its own, with a live preview, a snapshot per request, forks, and its own Postgres, on a Linux server you own.
agent: >-
  Set up Hermitbox's app builder on this Linux machine, following
  https://docs.hermitbox.dev/showcases/get-your-own-app-builder/. Install Hermitbox if it is missing,
  run `hermitbox example app-builder`, check with `hermitbox doctor` that the container tier is on,
  then start it and give me the address it prints. Ask me before using any model key, and never
  print one.
---

# Get your own AI app builder

The quickest way to get the code is the CLI: `hermitbox example app-builder` writes it into
`./app-builder`, a project of its own, and prints the commands that run it.

Try it: [build.hermitbox.dev](https://build.hermitbox.dev). Click **build it**, and an agent writes
a small app in a sandbox while the preview beside it shows the result, about 9 s after the request.
Type `make it blue`, then `fork v1`, and you have two apps side by side.

## Who needs this

- **A product where people describe an app and an AI writes it.** Each person's agent needs a
  machine of its own: a dev server to preview, a database the app really uses, and a way back when
  a change goes wrong. The code it runs was written a minute ago by a model, so it has to stay off
  your server and away from everyone else's app.
- **A team trying coding agents on real work.** Each idea gets a sandbox, every request is kept, and
  a bad turn is one `back v2` away.
- **Anyone hosting a demo of their own agent.** The open mode below adds the person check, the caps
  and the lifetime that let strangers try it on one server.

A sandbox nobody is using goes to sleep with its files and database kept, so idle apps cost disk
and nothing else.

## How it works

The app builder is one Bun server that talks to Hermitbox through its TypeScript SDK and nothing
else. Each app is one Hermitbox sandbox on your server.

| Part | What it is |
| --- | --- |
| The page | A console in the browser: requests and commands typed at a prompt, the live preview on the right |
| `serve.ts` | The page's API, the Turnstile check and the caps when it is open to anyone |
| An app | A sandbox from the `vite-react` template with a Postgres service, asked to stay off the host (`host-firewall`) |
| The agent | Claude Code or Codex with your key, run inside the sandbox; without a key, a scripted agent |
| A version | A snapshot of the sandbox, taken when each request ends |
| A fork or `back v2` | A new sandbox started from one of those snapshots |
| The preview | The template's dev server, reached through Hermitbox's edge |

The calls behind it, from `project.ts`:

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()

// An app: the vite-react template with its own Postgres, kept off the host.
const box = await hb.sandbox({
  template: 'vite-react',
  services: ['postgres'],
  require: ['host-firewall'],
  idle: '5m',
})

// After each request, a version.
const v1 = await box.snapshot()

// fork v1: a second app from that version, beside the first.
const second = await v1.fork()
console.log(second.previewUrl)
```

A host that can't give `host-firewall` refuses by name; the builder then makes the app without it
and the page says so.

## Build it

1. Install Hermitbox. On a server, as root, the server preset gives the container tier the
   `vite-react` template needs, and previews on your own domain:

   ```sh
   curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=<your domain> sh
   hermitbox doctor
   ```

2. Write the example and start it. It runs on [Bun](https://bun.sh):

   ```sh
   hermitbox example app-builder
   cd app-builder
   bun install
   bun serve.ts
   ```

   It prints `http://127.0.0.1:3210/` and listens there only.

3. Give it a real agent. Put your key in the environment before `bun serve.ts`:
   `ANTHROPIC_API_KEY` for Claude Code or `OPENAI_API_KEY` for Codex. The key goes to the agent's
   run in the sandbox and is never written to a file. Without one, the scripted agent builds a small
   list app, which is enough to see versions, forks and the database work.

4. To let other people in, the example's README has two ways: behind a password, or open to anyone
   with Turnstile, a cap on apps alive at once, a per-address allowance, a lifetime after which an
   app and its snapshots are deleted, and an allowlist of the hosts a sandbox may reach. `host/`
   puts it on a server of its own behind a Cloudflare Tunnel, the way build.hermitbox.dev runs.

## Limits

- **The container tier.** The `vite-react` template needs it, so the server preset (root) or a host
  with a container engine. `hermitbox doctor` says whether the host has it.
- **Memory decides how many.** Each app's sandbox holds a dev server and Postgres, so set
  `APP_BUILDER_UNITS` and `APP_BUILDER_MAX_PROJECTS` to what your server holds.
- **Times, measured on a 4-core, 8 GB server:** a new app's sandbox in 4 to 6 s, a request to its
  live preview in 8 to 9 s with the scripted agent, a fork in about 4 s. A real agent takes as long
  as the model does.

## What it costs

Your server, and your model use. The demo at build.hermitbox.dev runs on one 4-core, 8 GB server.
With no key, the scripted agent uses no model at all. Hermitbox adds nothing.
