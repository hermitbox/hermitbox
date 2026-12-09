---
title: Get your own Postgres
description: A page that gives each visitor a real PostgreSQL server in a Hermitbox sandbox, reachable with psql from anywhere, asleep while nobody is connected and woken by the next connection, with a fork button that copies it.
agent: >-
  Read https://docs.hermitbox.dev/showcases/get-your-own-postgres/ and set up the postgres example
  from hermitbox/hermitbox's examples/postgres (`hermitbox example postgres`) in my Cloudflare
  account, against my Hermitbox host. Build its template on the host first. Ask me for the hostnames
  to use, and put the Hermitbox key and the Turnstile secret in Worker secrets with wrangler, never
  in a file. Give me the address when it answers.
---

# Get your own Postgres

The quickest way to get the code is the CLI: `hermitbox example postgres` writes it into
`./postgres`, a project of its own, and prints the commands that run it.

Try it: [postgres.hermitbox.dev](https://postgres.hermitbox.dev). Click **get my database** and the
page gives you a `psql` line with the database's own password. Paste it into your terminal, or type
SQL in the page. Make a table, then click **sleep now** (or leave it alone for a minute): Postgres
stops and its memory is freed. Connect again and Hermitbox wakes it with your table, and the page
says how long the wake took. **fork** copies the database as it is into a second one, with its own
password and port.

## Who needs this

- **A preview per branch or pull request.** Each one gets a database of its own with the data it
  needs, copied from a seeded one in a few seconds, and it costs no memory while nobody looks.
- **An AI agent that works with data.** The agent gets a real Postgres to change as it likes; a fork
  before a risky migration is the undo.
- **A course, a workshop or a support case.** Everyone gets a server they reach with their own
  tools, and the ones nobody uses sleep.

## How it works

| Part | Where |
| --- | --- |
| The page | A Cloudflare Worker serves it and checks Turnstile before it makes a database. |
| Each database | A Durable Object: its name, its password, its sandbox's id and its deadlines. It runs the page's SQL and reads back every wake Hermitbox recorded. |
| The limits | One more Durable Object: databases alive at once and per address, and made in an hour. Hermitbox's own list of running sandboxes gives the number awake. |
| The database | A container sandbox on your Hermitbox host, made from the `postgres-18` template: PostgreSQL 18, 512 MB, no network, labelled `postgres.demo=database`. |
| `psql` from your terminal | The host's edge gives the sandbox's port 5432 a public TCP port, and wakes the sandbox when a connection comes to it. |

The template is built once per host by `scripts/template.ts`, from four shell scripts in
`sandbox/`. It starts from `alpine:3.22`, downloads a PostgreSQL 18 build and checks its sha256,
adds Alpine's OpenSSL, and runs `initdb`, so a database's first start takes about a second rather
than `initdb`'s ten:

```ts
import { Hermitbox } from 'hermitbox'

const template = await new Hermitbox().template({
  name: 'postgres-18',
  from: 'alpine:3.22',
  files: { '.hermitbox-postgres/start.sh': start, /* … */ },
  run: ['sh /data/.hermitbox-postgres/install.sh'],
  start: 'exec sh /data/.hermitbox-postgres/start.sh',
})
```

Each database is made from it with the SDK. The password goes as a secret, which Hermitbox seals and
never shows in the sandbox's record; the first start sets it and makes the database's own TLS key:

```ts
const box = await hb.sandbox({
  template: 'postgres-18',
  secrets: { POSTGRES_PASSWORD: password },
  network: 'none',
  ports: [{ name: 'postgres', port: 5432, audience: 'public', front: 'port' }],
  resources: { memoryMb: 512, pidsLimit: 128 },
  require: ['memory-limit', 'cpu-limit', 'private-pids'],
  idle: 60,
  ttl,
  labels: { 'postgres.demo': 'database', 'postgres.id': id },
})
const port = box.toJSON().endpoints.find((e) => e.name === 'postgres')?.publicPort
```

`idle: 60` puts the sandbox to sleep a minute after its last connection closes; an open `psql`
session keeps it awake. A sleep on a server host stops Postgres and frees its memory, and `/data`,
where the cluster lives, stays. The next connection to the public port wakes it at the host's edge.

The edge sends the connection on as soon as the sandbox runs, which is before Postgres listens. So
`start.sh` starts a small relay on 5432 first (`socat`), and Postgres on 5433; the relay holds each
connection until Postgres answers, and the connection that woke the database is the one that gets
in. On the demo's host Hermitbox boots a sleeping database in about half a second, and a `psql`
that wakes it has its prompt in about 2 s, Postgres's own start included.

The page's query box runs `psql` in the sandbox over Postgres's Unix socket, with the SQL on its
input and a 10 s `statement_timeout`:

```ts
const result = await box.run(['sh', '-c', PSQL], {
  stdin: sql,
  env: { PGOPTIONS: '-c statement_timeout=10000' },
  timeout: 30,
})
```

A fork is a snapshot and a sandbox made from it, which keeps the template's start command; the port
and the timers are given again, and the copy gets its own password with `ALTER ROLE`. The snapshot
is deleted once the copy has its own data:

```ts
const snapshot = await box.snapshot()
const copy = await snapshot.fork({ ports, idle: 60, ttl, labels })
await snapshot.delete()
```

`psql` reaches the database over TLS 1.3, and Postgres takes nothing else from the network:
`pg_hba.conf` allows only `hostssl` with SCRAM-SHA-256. The key exchange is the hybrid
post-quantum X25519MLKEM768 when the client's OpenSSL offers it (3.5 and later), X25519 otherwise.
The certificate is each database's own, self-signed with ECDSA P-384. The line the page gives first
saves it, over the page's HTTPS, and `psql` then connects with `sslmode=verify-ca` against it, so
only the server that holds that database's key gets the password.

The visitor's `postgres` role owns its database but isn't a superuser, so nothing it runs writes a
file outside the database's own. Hermitbox doesn't bound a sandbox's disk on a server host, so the
template's `start.sh` does: it counts the data every second while Postgres runs and stops Postgres
for good past 512 MB, and `temp_file_limit` bounds a query's temporary files.

## Build it

You need a Cloudflare account (Workers, Durable Objects) and Hermitbox on a Linux server with a
public address, installed with the server preset.

1. Install Hermitbox on the server with the hostname its API will answer on
   ([Hermitbox on a server](../hosting/server.md) has the details). Keep the API URL and project key
   it prints, and open the edge's public TCP ports in the server's firewall (20000 to 20100, unless
   `HERMITBOX_EDGE_PORT_RANGE` names others):

   ```sh
   curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=<api host> sh
   hermitbox doctor
   ```

2. Get the example on your own machine and build the template on the host, once:

   ```sh
   hermitbox example postgres
   cd postgres
   bun install
   HERMITBOX_API_URL=<api url> HERMITBOX_API_KEY=<key> bun run template
   ```

3. In `wrangler.toml`, put your page's hostname in `routes`, your host's API URL in
   `HERMITBOX_API_URL`, the name `psql` should reach it by in `POSTGRES_HOST` (an address record for
   the server, not proxied), and the site key of a Turnstile widget for the page's hostname in
   `TURNSTILE_SITE_KEY`. Give the Worker its secrets and deploy:

   ```sh
   bunx wrangler secret put HERMITBOX_API_KEY
   bunx wrangler secret put TURNSTILE_SECRET
   bun run deploy
   ```

To try it first on your own machine, copy `.dev.vars.example` to `.dev.vars`, fill in the API URL,
the key and the host, and run `bun run dev`; the page answers at `http://localhost:8787`.

## Limits

| Variable | Default | What it limits |
| --- | --- | --- |
| `POSTGRES_AWAKE` | 3 | Databases the page makes or wakes while this many are awake; past it, the visitor is told to try again in a minute |
| `POSTGRES_LIVE` | 40 | Databases alive at once, asleep or awake |
| `POSTGRES_ADDRESS` | 3 | Databases one address holds at once, forks included |
| `POSTGRES_MAX_AGE_DAYS` | 3 | Days a database lasts from when it was made |

A database also ends a day after its last use: a visit to its page, a query, or a connection that
woke it. One whose data passes 512 MB is stopped within a second and deleted. The rest are in
`src/limits.ts`.

Hermitbox reserves memory in units of 512 MB and 250 ms of CPU. An awake database takes one unit
though an idle Postgres here uses about 20 MB of it; an asleep one keeps its disk, about 120 MB,
and takes none, so a host holds far more databases than it runs at once. A `psql` connection wakes
its database whatever `POSTGRES_AWAKE` says, since the edge wakes it before the Worker hears of it;
past the host's own units, Hermitbox refuses the wake and the connection closes.

## What it costs

Cloudflare bills the Worker and the Durable Objects on your account, at
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/). The databases run
on your own server.
