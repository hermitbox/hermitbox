---
title: Get your own Postgres on Cloudflare
description: A Postgres database per preview, branch or AI-built app, made in seconds in your own Cloudflare account, asleep when nobody uses it.
agent: >-
  Give this project its own Postgres in my Cloudflare account with Hermitbox. Run
  `hermitbox db link cloudflare --account <id>` with my API token in CLOUDFLARE_API_TOKEN, then
  `hermitbox db create dev --on cloudflare`, run `hermitbox db bridge dev` and put the DATABASE_URL
  it prints in the project's local environment file (never a committed one), run the migrations,
  and tell me what they did.
---

# Get your own Postgres on Cloudflare

The quickest way to get the code of the demo below is the CLI: `hermitbox example postgres` writes
it into `./postgres`, a project of its own, and prints the commands that run it. The steps on this
page need no code: `hermitbox db` makes the databases in your account.

Every preview, branch and app an AI builds wants a database of its own. A real one, not a mock, so
its migrations and queries are the ones that ship. But a database server that runs all day for each
of them, when most of them are idle most of the day, is a lot of servers to pay for and look after.

Here each database is a Cloudflare Durable Object in your own account, with Postgres inside it.
Making one takes about three seconds, most of it Postgres's own initdb. When nobody sends it a
statement for two minutes it shuts Postgres down and leaves memory, and Cloudflare can evict it; its
data stays in the object's SQLite. The next connection wakes it in about half a second, measured on
Cloudflare. You can have one per pull request and forget the ones nobody opens.

[Try one first](https://postgres.hermitbox.dev): one click there makes a database for you alone, with
a SQL console on it and the line that reaches it from your machine. A demo database is deleted a day
after you last use it, and lasts at most a week however much you use it; the ones you make in your
own account below have neither limit.

## What runs where

| Part          | Where                                                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Postgres      | [PGlite](https://github.com/electric-sql/pglite): Postgres 17 built for WebAssembly, one per Durable Object, with pgvector. |
| Its files     | Rows in that object's SQLite: one row per 8 KiB page, written as each statement ends.                                       |
| The databases | The `hermitbox-db` Worker, which Hermitbox puts in your account. It holds a catalog of names and one object per database.  |
| A connection  | Postgres's wire protocol over a WebSocket, from a small bridge on 127.0.0.1 on your machine or in a sandbox.                 |

Hermitbox holds the Worker's key on your machine. Each database has a token of its own, which admits
that one database and ends with it; a sandbox only ever gets that token, never the key.

## Build it

1. Install Hermitbox, as your own user:

   ```sh
   curl -fsSL https://hbx.sh | sh
   ```

2. Put the Worker in your Cloudflare account. Make an API token with one permission,
   **Account › Workers Scripts › Edit**, for that account only:

   ```sh
   CLOUDFLARE_API_TOKEN='…' hermitbox db link cloudflare --account <account-id>
   ```

3. Make a database, and one per branch from it:

   ```sh
   hermitbox db create dev --on cloudflare
   hermitbox db fork dev pr-42 --on cloudflare
   ```

4. Reach it from your machine. The bridge serves it on 127.0.0.1 and prints its `DATABASE_URL`, for
   psql or your app:

   ```sh
   hermitbox db bridge dev
   # DATABASE_URL=postgres://postgres:…@127.0.0.1:…/postgres
   ```

5. Or give it to a sandbox. In the spec that `hermitbox sandbox create --spec` reads, name the
   database, and the app reads `DATABASE_URL` as it would anywhere:

   ```json
   {
     "image": "oven/bun:1",
     "entrypoint": ["bun", "server.ts"],
     "postgres": { "name": "dev", "on": "cloudflare" }
   }
   ```

   ```ts
   // server.ts
   import { SQL } from 'bun'

   const sql = new SQL(process.env.DATABASE_URL)
   await sql`create table if not exists visits (at timestamptz default now())`
   Bun.serve({
     port: 3000,
     async fetch() {
       await sql`insert into visits default values`
       const [{ count }] = await sql`select count(*) from visits`
       return new Response(`${count} visits\n`)
     },
   })
   ```

   The sandbox gets the database's token, a password of its own and a `DATABASE_URL` holding it,
   all as secrets. The bridge runs in the sandbox on every boot, and the app starts once it
   listens. [Development databases](../guides/databases.md#in-a-sandbox) has the details and what
   is refused.

## Limits

- **One backend.** Every connection shares one Postgres backend, as in a development database:
  right for an app, a preview or a test run, not for many writers at once.
- **128 MB of memory**, a Durable Object's whole allowance, for Postgres and its page cache
  together.
- **1 GB stored** per database in the Worker's policy; past it, a database refuses statements.
- A fork copies every page, so it takes about as long as reading them: about two seconds for 29 MiB.

## What it costs

Cloudflare bills Durable Objects on your own account for their requests, the time they are awake
and what they store, at [Cloudflare's Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).
A database that sleeps is billed for its stored pages alone, so the ones nobody opens cost the
storage of their pages. Hermitbox adds nothing.
