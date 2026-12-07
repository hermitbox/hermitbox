<!-- SPDX-License-Identifier: Apache-2.0 -->
# The app builder

Type what you want and a coding agent builds it in a Hermitbox sandbox.

Type what you want; a coding agent builds it in a Hermitbox sandbox while you watch. It is an
example of an app built on Hermitbox's public SDK alone. The page opens on one screen with a
button; the click makes an app and builds a first version, and from then on it is a console where
each thing Hermitbox does prints one line with how long it took, beside the live preview. The
showcase [Get your own AI app builder](../../docs/showcases/get-your-own-app-builder.md) walks
through it. It shows:

- **The agent at work in its sandbox.** Claude Code or Codex, installed from Hermitbox's
  coding-agent catalog (`hermitbox/coding-agents`), runs inside the project's sandbox with your own
  key, and its steps stream to the page. Without a key, a scripted agent builds a small app instead.
- **A live preview** through the edge, the `vite-react` template's dev server, which reloads as the
  agent changes files.
- **Versions.** Every request is saved as a snapshot; step back to any of them.
- **Forks.** Fork a version into a second app and try another idea beside the first.
- **A database** inside the sandbox: PostgreSQL, composed with the template (`services:
  ['postgres']`), which the generated app's own API uses. The Database tab shows its tables.
- **Live metrics and logs** of the sandbox.
- **Sleep and wake.** An idle sandbox sleeps (five minutes by default, or "sleep now"); opening
  its preview wakes it with its files and database as they were.
- **Isolation.** Each sandbox is asked for `host-firewall`, so the generated app can't reach the
  host, its neighbours or private networks. The Isolation tab tries them from inside the sandbox
  and shows what the sandbox guarantees. A host that can't give it refuses by name, and the app is
  made without it and says so on the page.
- **Export** to a git repository: a bundle to clone, or a push to a remote of yours (`https://`,
  `ssh://` or `user@host:path`; never a path on the machine it runs on).
- **Many people at once.** Each browser keeps a tag of its own; its apps are its own, built side
  by side on one host, and a reload finds them again.

## The console

Anything that isn't a command is a request to the agent, and each request ends in a snapshot.

| Command                         | What it does                                                        |
| ------------------------------- | ------------------------------------------------------------------- |
| `versions`                      | The app's snapshots                                                 |
| `back v2`                       | Restore v2 into a fresh sandbox                                     |
| `fork v2`                       | A second app from v2                                                |
| `apps`, `open hbx-…`            | Your apps, and switch to one                                        |
| `sleep`, `wake`                 | Sleep the sandbox now (opening the preview wakes it too)            |
| `stats`                         | CPU, memory, processes, disk and network of the sandbox             |
| `db`                            | The app's PostgreSQL tables                                         |
| `isolation`                     | Try the host, neighbours, private networks and metadata from inside |
| `export`                        | The files as a git bundle                                           |
| `key sk-…`, `key clear`         | Run Claude Code or Codex with your key, kept in that tab only       |
| `new`, `clear`, `about`, `help` | Another app, a clean screen, credits, this list                     |

## Run it

On a machine where Hermitbox is installed (`curl -fsSL https://hbx.sh | sh`), from this directory:

```sh
bun install
bun serve.ts
```

It prints `http://127.0.0.1:3210/`. The SDK reads the URL and key the installer saved; elsewhere,
set `HERMITBOX_API_URL` and `HERMITBOX_API_KEY`.

The agent is the first whose key is in the environment: `ANTHROPIC_API_KEY` or
`CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) for Claude Code, `OPENAI_API_KEY` or
`CODEX_API_KEY` for Codex. `APP_BUILDER_AGENT=scripted|claude|codex` names one. The key goes to the
agent's run in the sandbox alone, never to a file.

| Setting             | Default                                                                                               |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| `APP_BUILDER_PORT`  | `3210`, on 127.0.0.1 only; hosted, the platform's `PORT`                                              |
| `APP_BUILDER_IDLE`  | `5m`: how long a sandbox waits before it sleeps                                                       |
| `APP_BUILDER_STATE` | `~/.local/state/hermitbox-app-builder/projects.json`: which sandbox and snapshots belong to which app |

Hermitbox's container tier runs the `vite-react` template; `hermitbox doctor` says whether this host
has it.

## Host it

`examples/app-builder/Dockerfile` builds it as a service of its own, from the repository's root,
and `railway.json` beside it is that build for Railway (set the service's config file to
`/examples/app-builder/railway.json`). Hosted, it needs:

| Variable                                    | Value                                                                 |
| ------------------------------------------- | --------------------------------------------------------------------- |
| `APP_BUILDER_PUBLIC_URL`                    | The address people open, such as `https://${{RAILWAY_PUBLIC_DOMAIN}}` |
| `APP_BUILDER_PASSWORD`                      | At least 16 characters; the browser asks for it, with any user name   |
| `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` | The Hermitbox its projects run on                                     |

With `APP_BUILDER_PUBLIC_URL` set it listens on every address at `PORT` and asks every request for
the password, and it won't start without one. Mount a volume at `/data` to keep which sandbox
belongs to which app across deploys; the image runs as the `bun` user, so the volume must be
writable by it (Railway mounts volumes as root: set `RAILWAY_RUN_UID=0` there). The Hermitbox it points at needs the container tier: a server
from the [server preset](../../docs/hosting/index.md), not a managed container service such as
Railway's, whose Hermitbox runs the process tier only.

## Open it to anyone

Hosted with Turnstile in place of the password, anyone can try it, so it holds what one server can
afford. Each visitor proves they are a person once per new app; each app, with every sandbox and
snapshot it made, is deleted after its lifetime; and its sandbox reaches only the hosts you list.
Without a key the scripted agent builds the app, which costs nothing in model use. A visitor may
paste their own Anthropic or OpenAI key: it stays in their browser tab, goes with each request to
the agent's run in their sandbox, and is never saved or logged. An export is a bundle to download;
nothing is pushed from the server.

| Variable                                                            | What it does                                                                                               |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `APP_BUILDER_TURNSTILE_SITE_KEY` and `APP_BUILDER_TURNSTILE_SECRET` | A Cloudflare Turnstile widget; with them and no password, it is open to anyone                             |
| `APP_BUILDER_LIFETIME_MINUTES`                                      | How long an app lives before it and its sandboxes and snapshots are deleted                                |
| `APP_BUILDER_MAX_PROJECTS`                                          | Apps alive at once, across everyone                                                                        |
| `APP_BUILDER_PER_IP`                                                | New apps and forks one address may make in an hour                                                         |
| `APP_BUILDER_CLIENT_IP_HEADER`                                      | The header a fronting proxy puts the visitor's address in, such as `cf-connecting-ip`                      |
| `APP_BUILDER_UNITS`                                                 | Units each sandbox asks for (a unit is 512 MiB and a quarter of a core)                                    |
| `APP_BUILDER_EGRESS`                                                | The only hosts a sandbox reaches, comma-separated                                                          |
| `APP_BUILDER_MIN_FREE_GB`                                           | Free disk to keep: below it, no new app is made                                                            |
| `APP_BUILDER_HOSTNAME`                                              | The address it listens on, such as `127.0.0.1` behind a tunnel                                             |
| `APP_BUILDER_LABEL`                                                 | The label on its sandboxes (`app-builder.project`); builders sharing one project each sweep only their own |

Give it a [project](../../docs/concepts/sandboxes.md#projects-and-keys) of its own as well, so
Hermitbox itself caps what visitors' sandboxes can hold: `hermitbox project create --max-running 3
--max-units-per-sandbox 4 --max-ttl 15m --key`.

`host/` puts it on a server of its own the way we host it: Hermitbox's server preset for the
sandboxes and their previews, the app builder on loopback as its own user, and a Cloudflare Tunnel
that carries your address to it, so the server opens only 80 and 443 (the previews) and SSH. On
the server, after `curl -fsSL https://hbx.sh | HERMITBOX_DOMAIN=<domain> sh` as root:

1. Write `/etc/app-builder/app-builder.env` with `APP_BUILDER_PUBLIC_URL`, `APP_BUILDER_PORT`,
   `HERMITBOX_API_URL`, `HERMITBOX_API_KEY` (the project's key) and the variables above.
2. Create a locally configured tunnel and save its credentials as `/etc/app-builder/tunnel.json`
   (`cloudflared tunnel create`), and point your host name's DNS at it
   (`cloudflared tunnel route dns`).
3. Run `examples/app-builder/host/deploy.sh` from a clone of this repository. It installs pinned
   Bun and cloudflared, checking their digests, and starts `app-builder.service` and
   `app-builder-tunnel.service`. Run it again after pulling to update.

## How it is put together

| File                         | What it does                                                                |
| ---------------------------- | --------------------------------------------------------------------------- |
| `serve.ts`                   | The page and its JSON and event-stream API                                  |
| `project.ts`                 | Apps: create, a turn, versions, restore, fork, sleep                        |
| `agents.ts`                  | Choosing the agent, installing it, reading its output                       |
| `inspect.ts`                 | Status, metrics and logs, database, reachability, export                    |
| `hosting.ts`                 | Where it listens, and the password it asks for when hosted                  |
| `public.ts`                  | The limits that open it to anyone: Turnstile, allowances, lifetime          |
| `host/`                      | A server of its own: the deploy script, its units, the tunnel's config      |
| `Dockerfile`, `railway.json` | Its image as a service of its own, and that build on Railway                |
| `sandbox/`                   | The scripted agent and the reachability tries, run inside the sandbox       |
| `public/`                    | The console page; `console.css` is the shared console theme, kept unchanged |

`control/e2e/app-builder.e2e.test.ts` runs it in CI against a real deployment with the scripted
agent: two people building at once, versions, a restore, a fork, the database, sleep and wake, the
reachability tries and the export.
