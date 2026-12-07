---
title: Development databases
description: A Postgres database for development in one command, as your own user. Fork it per branch; it sleeps when nothing is connected.
agent: >-
  Give this project a development Postgres database with Hermitbox. Run `hermitbox db create dev`,
  put the `DATABASE_URL` it prints into the project's local environment file (never a committed
  one), run the project's migrations against it, and tell me the URL and what the migrations did.
---

# Development databases

`hermitbox db` makes Postgres databases for development on your machine, as your own user. Each
one prints a `DATABASE_URL` your code and tools already understand:

```sh
hermitbox db create dev
# DATABASE_URL=postgres://postgres:<password>@127.0.0.1:54320/postgres
```

**A development database: one backend, 128 MB.** Read that before you rely on one:

- **One backend.** Every connection to a database shares its one Postgres backend, in turn. `SET`,
  temporary tables and an open transaction are seen by every connection to it. Prepared statements
  are the exception: each connection's names are its own, so clients that name theirs `P0` (Bun,
  pgx, Prisma) never collide.
- **128 MB.** That is a database's memory on Cloudflare, the backend Hermitbox uses once a
  Cloudflare account is linked. On your machine an awake database takes about 300 MB and a
  sleeping one none.
- **For development.** It is PGlite, Postgres 17.5 compiled to WebAssembly, with no replication
  and no TLS. It listens on 127.0.0.1 only, and every database has a password of its own, in its
  `DATABASE_URL`, because other accounts on your machine reach 127.0.0.1 too. A client proves it
  with SCRAM-SHA-256, so the password never crosses the socket.

## Fork one per branch

```sh
hermitbox db fork dev pr-42
# DATABASE_URL=postgres://postgres:<password>@127.0.0.1:54321/postgres
```

A fork is a full copy that goes its own way: what you write to `pr-42` never reaches `dev`. A
database that is awake keeps its connections while it is copied.

## Sleep and wake

A database with no connection for five minutes sleeps: its Postgres process ends and its data
stays on disk. The next connection wakes it in about half a second, on the same port.
`hermitbox db sleep dev` puts one to sleep now. `HERMITBOX_DB_IDLE_SECONDS` changes the five
minutes.

## In a sandbox

A sandbox spec can name a database in the file `--spec` reads. The CLI resolves it before
anything is sent, and the API never sees the field.

- **`"postgres": "dev"`**, a database on your machine, is refused with the reason. A sandbox never
  reaches this host's services, whatever its network, because Hermitbox keeps sandboxes off the
  host, and nothing yet carries a database's connections from this host into a sandbox. Use the
  `DATABASE_URL` from your machine until that relay exists.
- **`"postgres": { "name": "dev", "on": "cloudflare" }`**, a database in your linked Cloudflare
  account, is put in the sandbox. It gets, as secrets (never environment values you can read in the
  spec), the database's own token, a password of its own that the bridge asks every client for (the
  same on a create retried with its `--idempotency-key`), and
  `DATABASE_URL=postgres://postgres:<password>@127.0.0.1:5432/postgres` holding it; and, if the spec
  has an egress allowlist, the Worker's host added to it. The bridge is one of the sandbox's
  `processes`, `postgres-bridge`, so its agent starts it on every boot: after a wake, a restart, a
  move or a fork, the database answers again with nothing to run. The bridge names its port as its
  `readyPort`, so the agent starts the spec's own `entrypoint` (a template's `start` command among
  them) and its other `processes` once the bridge listens, and one that connects at startup (to run
  migrations, say) finds the database there; after 30 seconds without it, they start anyway and the
  sandbox's logbook says the bridge isn't listening. Once the sandbox is made, the CLI checks its
  image for `sh` and for Bun or Node 22 (a global `WebSocket`), and that nothing in it already
  listens on 127.0.0.1:5432, then writes the bridge into its storage and waits until the bridge
  itself holds the port. An image without them (a distroless one has no `sh`), an image with its own
  listener on 5432, a spec with `network: none`, `start: false` or an egress deny rule matching the
  Worker's host, or one that exposes port 5432 (the bridge's port is never exposed), or one made
  from a snapshot or a template that doesn't list its `processes` (the bridge would replace those it
  starts; `[]` says it has none) is refused with the reason, and a sandbox that couldn't get its
  bridge is deleted, unless the create named an `--idempotency-key`: a retry answers with the
  sandbox made the first time, so that one is left, and its bridge, already running, is kept. The
  node must announce `processes` and `process-ready` for the sandbox's tier; one that doesn't is
  refused by name.

```json
{ "image": "oven/bun:1", "postgres": { "name": "dev", "on": "cloudflare" } }
```

## On Cloudflare, in your own account

The same databases can live in your own Cloudflare account instead, one Durable Object each, so
they are there when your machine is off. Hermitbox puts one Worker, `hermitbox-db`, in the
account and keeps its key; it runs nothing of its own there and sees nothing you store.

Make an API token with one permission, **Account › Workers Scripts › Edit**, on that account
only, then link it. The token is read from `CLOUDFLARE_API_TOKEN` or standard input and never
printed:

```sh
hermitbox db link cloudflare --account <account id> < token.txt
hermitbox db create dev --on cloudflare
hermitbox db bridge dev
# DATABASE_URL=postgres://postgres:<password>@127.0.0.1:41234/postgres
```

`bridge` serves the database on 127.0.0.1 for as long as it runs, and asks every client for a
password made from the database's own token, so it is the same each time you start the bridge;
any Postgres client connects with the `DATABASE_URL` it prints. `ls`, `url`, `fork`, `sleep` and `rm` take `--on cloudflare` too, and `hermitbox mcp` gives
an agent the same verbs as tools (`cloud_database_list`, `_create`, `_fork`, `_sleep`, `_delete`).
These tools are on `hermitbox mcp`'s stdio transport only, where the agent runs as you; its HTTP
transport, which anyone with the project key reaches, has the project's tools alone. Linking takes
a token, so it stays a command a person runs; no tool takes one.

- **A token without the permission** is refused, naming the permission and the step that needed
  it. So is an account whose plan takes Workers smaller than this one (it needs Workers Paid),
  and one with no workers.dev subdomain yet (choose one in the dashboard's Workers & Pages once).
- **Linking again** uploads the Worker again and makes a new key. The databases stay; a link on
  another machine stops working until it links again too.
- **`hermitbox db unlink cloudflare`** deletes the stored token and key and says what stays in
  the account: the Worker and every database's data. With `--delete-worker` it deletes the Worker
  and every database first. Either way, revoke the token in Cloudflare if nothing else uses it.
- **The Worker comes signed.** A released `hermitbox` takes it from its own release and checks the
  release's signature and the file's sha256 before it uploads anything; if either check fails it
  refuses and says which.
- **Nothing local changes.** Without `--on cloudflare`, every verb is the local one, linked or not.

A sandbox spec can name one too (see In a sandbox, above).

## The rest

```sh
hermitbox db ls            # every database, awake or asleep, and its URL
hermitbox db url dev       # one database's URL
hermitbox db rm pr-42      # delete a database and its data
```

A small supervisor holds every database's port while you are logged in. The first `hermitbox db`
command starts it, and so does the first one after a restart. Databases live under
`~/.local/share/hermitbox/db`. Nothing else is installed: Postgres comes inside the `hermitbox`
binary.
