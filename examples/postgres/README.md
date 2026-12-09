<!-- SPDX-License-Identifier: Apache-2.0 -->
# Your own Postgres

A real PostgreSQL server per visitor, reached with psql and woken by its next connection.

Each visitor's database is PostgreSQL 18 in a Hermitbox sandbox of its own. The page opens on one
screen: what it is, a button, the command that gets this example on your own machine, and the
limits. A click checks Turnstile and makes the database from the `postgres-18`
template, with the time Hermitbox took. The page then shows a `psql` line with the database's own
password and public port, and a query box. A minute after the last connection closes, Hermitbox puts
the sandbox to sleep; the next connection, from `psql` or the page, wakes it with its data, and the
page says what woke it and how long it took. **fork** copies the database as it is into a second
sandbox with its own password and port. To build it step by step, see
[Get your own Postgres](../../docs/showcases/get-your-own-postgres.md).

## How it works

```
browser ──HTTPS──▶ Cloudflare Worker ──▶ one Durable Object per database ──HTTPS──▶ Hermitbox host
                          │                                                          │
                          └── Turnstile, and one Durable Object for the limits        │
psql ───────────────TLS over TCP, to the host's edge, which wakes the sandbox ───────┘
```

- **The Worker** (`src/worker.ts`) serves the page from `public/`, checks Turnstile before it makes
  a database, and passes the page's other requests to the database's Durable Object.
- **A database** (`src/database.ts`) is a Durable Object. It makes the sandbox (or forks another
  database's), keeps its password and deadlines, runs the page's SQL, and reads back each wake
  Hermitbox recorded, with what caused it and how long it took.
- **The sandbox** (`src/sandbox.ts`) is made with the SDK from the template: `network: 'none'`, half
  a gigabyte of memory, CPU and process limits it `require`s, a public TCP port for Postgres, an
  `idle` of 60 s after which Hermitbox puts it to sleep, and a `ttl` that ends with the database.
  The password goes as a sealed secret.
- **The template** (`src/template.ts`, `sandbox/`) is built once per host by `bun run template`:
  PostgreSQL 18 on `alpine:3.22`, Alpine's OpenSSL, and a cluster made at build time. Its
  `start.sh` sets the password and makes the TLS key on a database's first start, and puts a relay
  on 5432 that holds each connection until Postgres answers on 5433, because the edge sends a
  waking connection on before Postgres listens.
- **The limits** (`src/gate.ts`, `src/limits.ts`) are one Durable Object every new database asks:
  databases alive at once, per address, and made in an hour. Databases awake at once have their own
  cap, read from Hermitbox's list of running sandboxes before the page makes or wakes one.
- **The Hermitbox key** is a secret of the Worker. The page sees its databases' state, ports and
  passwords, never the key.

A database is deleted with its sandbox a day after its last use (a visit to its page, a query, or a
connection that woke it), three days after it was made, or once its data passes 512 MB.

## Run it

```sh
bun install
HERMITBOX_API_URL=<api url> HERMITBOX_API_KEY=<key> bun run template   # once per host
cp .dev.vars.example .dev.vars   # your Hermitbox's API URL, key and host, and Turnstile's test keys
bun run dev                      # http://localhost:8787
```

The databases run on the Hermitbox in `.dev.vars`, and `psql` reaches them through its edge, so it
needs a public address for a terminal elsewhere to connect.

To host it, you need Hermitbox on a Linux server with a public address and the server preset
([Hermitbox on a server](../../docs/hosting/server.md)), and a Cloudflare account:

1. Install Hermitbox on the server, as root, and keep the API URL and key it prints. Open the
   edge's public TCP ports (20000 to 20100 by default) in the server's firewall:

   ```sh
   curl -fsSL https://hbx.sh | sudo HERMITBOX_DOMAIN=postgres-api.example.com sh
   ```

2. Build the template on it once (`bun run template`, above), and make a Turnstile widget for the
   page's hostname in the Cloudflare dashboard.

3. In `wrangler.toml`, put the page's hostname in `routes`, and under `[vars]` the host's API URL,
   the name `psql` reaches the server by (`POSTGRES_HOST`, an address record that is not proxied)
   and the Turnstile site key. Then give the Worker its secrets and deploy:

   ```sh
   bunx wrangler secret put HERMITBOX_API_KEY
   bunx wrangler secret put TURNSTILE_SECRET
   bun run deploy
   ```

| Variable                | Default | What it limits                                                  |
| ----------------------- | ------- | --------------------------------------------------------------- |
| `POSTGRES_AWAKE`        | 3       | Databases awake when the page makes or wakes one, each one unit |
| `POSTGRES_LIVE`         | 40      | Databases alive at once, asleep or awake                        |
| `POSTGRES_ADDRESS`      | 3       | Databases one address holds at once, forks included             |
| `POSTGRES_MAX_AGE_DAYS` | 3       | Days a database lasts from when it was made                     |

The rest are in `src/limits.ts`: a 10 s statement timeout for the page's queries, 4000 characters
of SQL at once, 512 MB of data.

## Limits worth knowing

- Hermitbox reserves memory in units of 512 MB and 250 ms of CPU. An awake database is one unit,
  though an idle Postgres uses about 20 MB of it; an asleep one holds its disk (about 120 MB) and no
  memory, so `POSTGRES_LIVE` can be far above `POSTGRES_AWAKE`.
- A `psql` connection wakes its database at the host's edge, before the Worker hears of it, so
  `POSTGRES_AWAKE` bounds only the page's makes and wakes; the host's own units bound the rest.
- The certificate is the database's own, self-signed: the page's line saves it over HTTPS and
  `psql` pins it with `sslmode=verify-ca`. The sandbox has no internet, so extensions are the ones
  the build carries.
- The visitor's role owns its database but isn't a superuser. `start.sh` counts the data every
  second and stops Postgres for good past 512 MB, since the host bounds no sandbox's disk.
