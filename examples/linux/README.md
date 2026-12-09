<!-- SPDX-License-Identifier: Apache-2.0 -->
# Rewind and fork a Linux machine

A Linux machine in the browser to snapshot, rewind, fork and put to sleep.

The page opens on one screen: what it is, a start button, the same in your own terminal, and the
limits. Nothing is made until the click. Then the page checks Turnstile, makes a Hermitbox sandbox
and opens its shell, with a timeline beside it:

- **snapshot** saves the machine's files as they are now, as a row in the timeline.
- **rewind** on a snapshot puts the machine back at that moment: a new sandbox from the snapshot,
  in the same place, with its files.
- **fork** on a snapshot opens machine 2 beside machine 1, made from that snapshot. Type in each and
  they go their own ways.
- **sleep** puts a machine to sleep. The next key you type wakes it, and the timeline says how long
  the wake took.

Close the tab and your machines sleep about a minute later; come back within a day and they wake on your
first key, files as you left them. The step-by-step is
[Rewind and fork a Linux machine](../../docs/showcases/rewind-and-fork-a-linux-machine.md).

## How it works

```
browser ──HTTPS/WebSocket──▶ Cloudflare Worker ──▶ one Durable Object per visitor ──HTTPS/WebSocket──▶ Hermitbox host
                                     │                         │
                                     └── Turnstile             └── one Durable Object for the cap on awake machines
```

- **The Worker** (`src/worker.ts`) serves the page from `public/`, gives each visitor a session
  named by a cookie, and checks Turnstile before the session makes its first machine.
- **A visitor's session** (`src/session.ts`) is a Durable Object. It holds the visitor's machines,
  snapshots and timeline (`src/timeline.ts`), calls Hermitbox's public API for each verb
  (`src/hermitbox.ts`), and carries each terminal: the page's socket on one side, the sandbox's
  agent socket on the other. A key typed into a sleeping machine wakes it first, then opens the
  terminal, then goes through.
- **Snapshot** is `POST /v1/sandboxes/{id}/snapshots`. A snapshot keeps the files under `/data`, the
  machine's home; a running sandbox restarts for it, so the shell starts again in the same files.
- **Rewind** and **fork** are both `POST /v1/snapshots/{id}/sandboxes`: a new sandbox from the
  snapshot. A rewind puts it where the old machine was; a fork puts it beside machine 1. Deleting a
  sandbox deletes its snapshots, so a machine a rewind replaced is stopped and kept while the
  timeline still lists a snapshot of it, and deleted once none is listed.
- **Sleep** is `POST /v1/sandboxes/{id}/sleep`, and a key's wake `POST /v1/sandboxes/{id}/wake`.
  The session puts a machine to sleep after five minutes without a key, or a minute after the last
  page closes. Before a sleep or a snapshot it hangs up the terminal's shell, since an open shell
  would hold the stop until its grace period ends.
- **The cap** (`src/capacity.ts`, `src/limits.ts`) is one Durable Object every session asks before
  a machine wakes or is made. Only awake machines count. When every place is taken, the page says
  so and waits; your machine stays asleep with its files until one frees. It also keeps the latest
  wake times, and the first screen shows their median.
- **The Hermitbox key** is a secret of the Worker. The page sees machine ids, states and times,
  never the key or an agent token.

Each sandbox is made with `network: 'none'`, CPU, memory and process limits that it `require`s (a
host that can't enforce them refuses instead of making a weaker sandbox), and a `ttl` that ends when
the visitor's week does, so Hermitbox deletes it even if the Worker never does.

## Run it yourself

To try the page on your own machine against a Hermitbox you run, from this directory:

```sh
bun install
cp .dev.vars.example .dev.vars   # your Hermitbox's API URL and key, and Turnstile's test keys
bun run dev                      # http://localhost:8787
```

To host it, you need a Linux server with a public address and a hostname whose DNS points at it,
and a Cloudflare account.

1. Install Hermitbox on the server, as root, with the server preset. It prints the API URL and a
   key:

   ```sh
   curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=linux-api.example.com sh
   ```

2. Make a Turnstile widget for your page's hostname in the Cloudflare dashboard.

3. In `wrangler.toml`, put your hostname in `routes`, and your API URL and the widget's site key
   under `[vars]`. Then give the Worker its secrets and deploy it:

   ```sh
   bunx wrangler@4.160.0 secret put HERMITBOX_API_KEY
   bunx wrangler@4.160.0 secret put TURNSTILE_SECRET
   bun run deploy
   ```

| Variable                | Default | What it limits                                                     |
| ----------------------- | ------- | ------------------------------------------------------------------ |
| `LINUX_RUNNING`         | 4       | Machines awake at once, every visitor together                     |
| `LINUX_STARTS_PER_HOUR` | 3       | First machines one address may start in an hour                    |
| `LINUX_STARTS_PER_DAY`  | 200     | First machines everyone together may start in a day                |
| `LINUX_SNAPSHOTS`       | 6       | Snapshots a visitor keeps; the oldest goes when one more is taken  |
| `LINUX_IDLE_S`          | 300     | Seconds without a key before a machine sleeps                      |
| `LINUX_AWAY_S`          | 60      | Seconds after the last page closes before its machines sleep       |
| `LINUX_KEEP_S`          | 86400   | Seconds the machines are kept after the last visit; a day at most  |
| `LINUX_MAX_AGE_S`       | 604800  | Seconds the machines are kept at most; a week at most              |
| `LINUX_VERBS`           | 60      | Snapshots, rewinds, forks, sleeps and closes per visitor in 10 min |
| `LINUX_CPU_MILLIS`      | 250     | CPU per machine, in thousandths of a core                          |
| `LINUX_MEMORY_MB`       | 256     | Memory per machine                                                 |
| `LINUX_PIDS`            | 128     | Processes per machine                                              |

## Limits worth knowing

- Hermitbox reserves memory for an awake sandbox in units of 512 MB and 250 ms of CPU, as many as
  its largest resource asks for; a machine here is one unit. A sleeping machine holds its files and
  no unit. Set `LINUX_RUNNING` to what the host holds beside anything else it runs. A host that is
  full answers `no_room`, and the page says to try again in a minute.
- A snapshot keeps files, not running programs: after a snapshot, a rewind or a wake from files, the
  shell starts again in `/data` with the files as they were.
- A visitor has at most two machines on the screen. To fork again, close machine 2 first.
- The tests in `test/` cover the timeline, the limits, the terminal's frames, the origin and cookie
  rules, and each verb against a stand-in for Hermitbox's API. Run them with
  `bun test examples/linux/test` from the repository's root.
