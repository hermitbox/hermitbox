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
# DATABASE_URL=postgres://postgres@127.0.0.1:54320/postgres
```

**A development database: one backend, 128 MB.** Read that before you rely on one:

- **One backend.** Every connection to a database shares its one Postgres backend, in turn. `SET`,
  temporary tables and an open transaction are seen by every connection to it. Prepared statements
  are the exception: each connection's names are its own, so clients that name theirs `P0` (Bun,
  pgx, Prisma) never collide.
- **128 MB.** That is a database's memory on Cloudflare, the backend Hermitbox uses once a
  Cloudflare account is linked. On your machine an awake database takes about 300 MB and a
  sleeping one none.
- **For development.** It is PGlite, Postgres 17.5 compiled to WebAssembly, with no replication,
  no TLS and no password: only your machine reaches it, on 127.0.0.1.

## Fork one per branch

```sh
hermitbox db fork dev pr-42
# DATABASE_URL=postgres://postgres@127.0.0.1:54321/postgres
```

A fork is a full copy that goes its own way: what you write to `pr-42` never reaches `dev`. A
database that is awake keeps its connections while it is copied.

## Sleep and wake

A database with no connection for five minutes sleeps: its Postgres process ends and its data
stays on disk. The next connection wakes it in about half a second, on the same port.
`hermitbox db sleep dev` puts one to sleep now. `HERMITBOX_DB_IDLE_SECONDS` changes the five
minutes.

## In a sandbox

A sandbox spec can name a database: `"postgres": "dev"` in the file `--spec` reads. The CLI
resolves it before anything is sent, and the API never sees the field. For a database on your
machine the answer today is a refusal that says why. A sandbox never reaches this host's
services, whatever its network, because Hermitbox keeps sandboxes off the host, and nothing yet
carries a database's connections from this host into a sandbox. Use the `DATABASE_URL` from your
machine until that relay exists.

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
