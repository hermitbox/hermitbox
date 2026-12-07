# Postgres in a Durable Object

Your own Postgres in a Durable Object, reachable with psql.

Live at [postgres.hermitbox.dev](https://postgres.hermitbox.dev).

A real Postgres, one per Cloudflare Durable Object, reached from a console in
your browser. Its data directory is rows in the object's own SQLite. When
nobody sends it a statement it sleeps and leaves memory; your next key wakes
it from those rows. `fork dev pr-42` copies a database into a second one
beside it, for a branch or a preview.

It is a development database: one backend (one connection at a time) and
128 MB of memory for Postgres and its page cache together, a Durable
Object's whole allowance. To have the same in your own Cloudflare account,
one per preview or branch, see
[Get your own Postgres on Cloudflare](../../docs/showcases/get-your-own-postgres.md).

## The idea in plain words

A development database is idle most of the day. A server that holds it costs
money all day anyway. A Durable Object is a small program with its own SQLite
database that Cloudflare keeps in memory only while it has work. Put Postgres
in that shape and a development database costs almost nothing while you are
not using it, wakes in a fraction of a second when you are, and copies in
about as long as it takes to read its pages.

| The database | Where it lives                                                                                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Postgres     | [PGlite](https://github.com/electric-sql/pglite) 0.3.15: Postgres 17.5 built for WebAssembly, one per object, with PGlite's pgvector 0.8.0.                                          |
| Its files    | `integrations/postgres/src/pages.ts`: a file system PGlite writes to, one row per file and each file's bytes as 8 KiB pages, Postgres's own page size. A page of zeros takes no row. |
| Durability   | PGlite syncs after every statement; the dirty pages go to SQLite in one transaction then, and the object's output gate holds the answer until they are stored.                       |
| Sleep        | `sleep`, or a minute with no statement: Postgres shuts down cleanly and PGlite leaves memory. Nothing stays running, so Cloudflare can evict the object.                             |
| Wake         | The next statement starts PGlite on the stored pages.                                                                                                                                |
| Fork         | The source shuts down, and its rows are copied, 256 pages at a time, into a new object. Both then go on alone.                                                                       |

## The console

The page opens on one screen: what you get, a **get my database** button,
and the three terminal lines that make the same database on your own Linux
(`curl -fsSL https://hbx.sh | sh`, `export PATH="$HOME/.local/bin:$PATH"`,
then `hermitbox db create dev`). Nothing is made until you click. The click runs an invisible
Turnstile check and opens a console on your database, called `dev`. What
this page runs on, and how to build it in your own account, is under _how
it works_. Each step prints a `[  OK  ]` line with how long it took,
measured in the page (a Worker's clock stands still while it computes):

```
dev=# create table notes (id serial, body text);
dev=# create extension vector;  pgvector 0.8.0 ships with it
dev=# \dx vector               installed extensions, by name
dev=# fork dev pr-42           copy dev into a new database, pr-42, and switch to it
pr-42=# \c dev                 switch back
dev=# sleep                    shut Postgres down; any key wakes it
dev=# stats                    pages stored, awake or not
dev=# \l                       your databases
dev=# hermitbox                the same database on your own machine
dev=# copy                     a prompt for your coding agent to set that up
```

SQL runs when a line ends with `;`, as in psql. `hermitbox` (or `\q`, or
the status line's _get hermitbox_) prints the install line and the
`hermitbox db` commands that make the same kind of database on your own
machine; the first fork points at it once.

## Measured on Cloudflare

One run against the deployed Worker, from `wrangler tail`: the Worker's own
wall time for each request, and what a client one network hop away saw
(about 120 to 190 ms of that is the network).

| Step                                   | Worker   | Client   |
| -------------------------------------- | -------- | -------- |
| First statement: make `dev`, initdb    | 3,001 ms | 3,163 ms |
| A statement on a running database      | 74 ms    | 211 ms   |
| 20,000 rows and an index               | 435 ms   | 567 ms   |
| `fork dev pr-42` (3,756 pages, 29 MiB) | 1,881 ms | 2,002 ms |
| First statement on the fork (wake)     | 501 ms   | 634 ms   |
| `sleep`                                | 81 ms    | 256 ms   |
| A statement after sleep (wake)         | 465 ms   | 594 ms   |

initdb is CPU: about 2.4 s of the 3 s. A fork is mostly waiting: 0.24 s of
CPU in 1.9 s, as its 29 MiB of pages are written into the new object's SQLite.

## psql or your app, on your own machine

Each database also answers Postgres's wire protocol over a WebSocket, so any
Postgres client can use it. In the console, `connect` (or `\conninfo`) prints
the line for it: Hermitbox's bridge serves the database on 127.0.0.1 and
prints its `DATABASE_URL`, and you connect as you would to a local Postgres:

```sh
curl -fsSL https://hbx.sh | sh
HERMITBOX_PG_TOKEN='…' hermitbox db bridge --wire 'wss://…/api/wire'
psql 'postgres://postgres:…@127.0.0.1:…/postgres' # the DATABASE_URL it prints
```

The same bridge is `integrations/postgres/bridge.ts`.
It listens on 127.0.0.1 and answers startup and authentication
itself with [pg-gateway](https://github.com/supabase-community/pg-gateway),
asking for a password made from the database's token (SCRAM-SHA-256), since
another account on the same machine reaches 127.0.0.1 too; the
`DATABASE_URL` it prints holds it. Every message after that
goes to the database over one WebSocket per connection, held until one the
client waits on (Query, Sync, Flush), so an extended query costs one round
trip. The token is the database's object id and a secret the object keeps,
and it ends with the database. It travels in the WebSocket's
`Sec-WebSocket-Protocol` header (`hermitbox`, then `hermitbox-token.<token>`,
as Hermitbox's agent sockets do), never in the address, so no log of a
request's URL keeps it; a token in the query string is refused. The WebSocket hibernates between
frames, so an idle connection costs nothing, and a frame for a sleeping
database wakes it.

Every client shares the database's one backend: `SET`, temporary tables and
an open transaction are seen by all of them, as with a pooler in statement
mode. That suits development, migrations and tests; it is not a server for
many users.

## Limits

A visitor's databases, at most 4 of them, each storing up to 96 MiB, are
deleted 24 hours after the visitor last used them; the page's address finds
them again until then. A database lives at most `POSTGRES_MAX_AGE_DAYS` days
from when it was made, however often it is used, and says so when it has
ended. A statement may be 16 KiB, and a result shows its first 100 rows. The
demo admits 60 visitors an hour, 5 from one address, and keeps at most
`POSTGRES_LIVE_DATABASES` databases alive across every visitor and
`POSTGRES_ADDRESS_DATABASES` from one address; past either a new one waits for
one to end (`src/limits.ts`, `src/gate.ts`). The three are Worker secrets set
at deploy; without them small defaults in `src/limits.ts` hold.

What is rough:

- A new database runs initdb in the object, about 2 seconds, and stores about
  27 MiB of pages: three databases' catalogs and the WAL.
- PGlite 0.3.15, not the newest: later versions ask for 128 MiB of memory
  before they start, which is all a Durable Object has. 0.3.15 starts at
  32 MiB. It passes Postgres 128 MB of shared buffers, so `integrations/postgres/scripts/assets.ts`
  changes that to 4 MB in its wasm, in the same bytes.
- Workers don't compile WebAssembly at run time. Postgres loads plpgsql and
  its encodings with dlopen, and Emscripten builds a small module per JS
  callback; all of them ship compiled, and `integrations/postgres/src/wasm.ts` hands them over when
  PGlite asks to compile the same bytes. pgvector's files are written into
  PGlite's file system when it starts (PGlite's own extension loader takes
  the Node path in workerd). Another extension would need the same.
- One connection, PGlite's: statements from two tabs take turns.
- No `COPY … FROM STDIN` (psql's `\copy … from`): PGlite 0.3.15 hangs or
  exits on it, so the console and the bridge refuse it with SQLSTATE 0A000
  before it reaches Postgres. `COPY … TO STDOUT` works.

## Run it yourself

You need [Bun](https://bun.sh) and a Cloudflare account on the Workers Paid
plan: the Worker is about 5.8 MB compressed, over the free plan's 3 MB.

From this directory (it isn't a workspace of the repository's root, so the
root's `bun install` leaves it out). Each script below first installs
`integrations/postgres`, whose code and PGlite the Worker is built from:

```sh
bun install
cp .dev.vars.example .dev.vars   # Turnstile's test keys
bun run dev                      # prepares PGlite's files, then wrangler dev
bun run check                    # types
```

To deploy, put your own host in `routes` in `wrangler.toml` in place of
postgres.hermitbox.dev (it must be a zone in your account), make a Turnstile
widget for that host, put its site key there in place of the demo's, then:

```sh
bunx wrangler secret put TURNSTILE_SECRET
bunx wrangler secret put POSTGRES_LIVE_DATABASES     # optional: databases alive at once
bunx wrangler secret put POSTGRES_ADDRESS_DATABASES  # optional: ... from one address
bunx wrangler secret put POSTGRES_MAX_AGE_DAYS       # optional: a database's longest life
bun run deploy
```
