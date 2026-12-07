// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `hermitbox db`: development Postgres databases on this machine, as this user. Each is PGlite
 * (Postgres compiled to WebAssembly) behind a port on 127.0.0.1, run by the supervisor
 * (`db-serve.ts`), which the verbs start when it is not running. `create` prints a
 * `DATABASE_URL`; `fork` copies one; a database with no connection sleeps and the next
 * connection wakes it. A development database: one backend, shared by every connection. Not for
 * the supervisor's own work.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { StatusCodes } from 'http-status-codes'
import { SECOND_MS } from '../../control/src/durations.ts'
import { bound } from './db-log.ts'
import {
  Conflict,
  type DatabaseView,
  NotFound,
  Supervisor,
  selfCommand,
} from './db-serve.ts'
import { type DbPaths, dbPaths } from './db-store.ts'
import { DB_GUARANTEE, DB_VERBS, IDLE_MS } from './db-verbs.ts'
import { acquireLifecycle } from './up-local-lock.ts'

/** How long a verb waits for a supervisor it started to answer. */
const START_WAIT_MS = 10 * SECOND_MS
const START_POLL_MS = SECOND_MS / 10

/** The idle time, from `HERMITBOX_DB_IDLE_SECONDS` when it is a positive whole number. */
function idleMs(env = process.env) {
  const seconds = Number(env.HERMITBOX_DB_IDLE_SECONDS)
  return Number.isInteger(seconds) && seconds > 0
    ? seconds * SECOND_MS
    : IDLE_MS
}

export async function db(args: string[]) {
  const where = place(args)
  const [verb, ...rest] = where.args
  if (verb === 'link' || verb === 'unlink') {
    if (rest[0] !== 'cloudflare')
      throw new Error(`Usage: hermitbox db ${verb} cloudflare`)
    const cloud = await import('./db-cloud.ts')
    return verb === 'link'
      ? cloud.link(rest.slice(1))
      : cloud.unlink(rest.slice(1))
  }
  if (where.on === 'cloudflare' || verb === 'bridge')
    return (await import('./db-cloud-verbs.ts')).cloudVerb(verb, rest)
  const paths = dbPaths()
  switch (verb) {
    case 'instance':
      return (await import('./db-backend.ts')).backend(rest)
    case 'serve':
      return serve(paths)
    case 'create': {
      const made = await ask<DatabaseView>(paths, 'POST', '/create', {
        name: rest[0],
      })
      console.log(`DATABASE_URL=${made.url}`)
      console.error(
        `Created ${made.name}: ${DB_GUARANTEE}. It sleeps after ${idleMs() / SECOND_MS} seconds without a connection; the next one wakes it.`,
      )
      return
    }
    case 'url':
      console.log(
        (await ask<DatabaseView>(paths, 'GET', `/db/${need(rest[0])}`)).url,
      )
      return
    case 'ls':
      return ask<DatabaseView[]>(paths, 'GET', '/db')
    case 'fork': {
      const made = await ask<DatabaseView>(paths, 'POST', '/fork', {
        from: need(rest[0]),
        to: rest[1],
      })
      console.log(`DATABASE_URL=${made.url}`)
      console.error(`Forked ${rest[0]} into ${made.name}: ${DB_GUARANTEE}.`)
      return
    }
    case 'sleep':
      await ask(paths, 'POST', `/db/${need(rest[0])}/sleep`)
      console.error(`${rest[0]} is asleep; the next connection wakes it.`)
      return
    case 'rm':
      await ask(paths, 'DELETE', `/db/${need(rest[0])}`)
      console.error(`Deleted ${rest[0]} and its data.`)
      return
  }
  const verbs = DB_VERBS.join('|')
  throw new Error(
    `Usage: hermitbox db <${verbs}> [name] [--on local|cloudflare]`,
  )
}

/** Takes `--on <where>` out of the arguments: local (the default) or cloudflare. */
function place(args: string[]) {
  const at = args.indexOf('--on')
  if (at < 0) return { on: 'local', args }
  const on = args[at + 1]
  if (on !== 'local' && on !== 'cloudflare')
    throw new Error(
      `--on takes local or cloudflare; got ${JSON.stringify(on ?? '')}`,
    )
  return { on, args: [...args.slice(0, at), ...args.slice(at + 2)] }
}

/** The local database called `name`, from the supervisor (started if it is not running). */
export function localDatabase(name: string) {
  return ask<DatabaseView>(dbPaths(), 'GET', `/db/${encodeURIComponent(name)}`)
}

function need(name: string | undefined) {
  if (!name) throw new Error('Name the database: hermitbox db <verb> <name>')
  return encodeURIComponent(name)
}

/** Sends one request to the supervisor, starting it first when nothing answers. */
async function ask<T>(
  paths: DbPaths,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const send = () =>
    fetch(`http://db${path}`, {
      unix: paths.socket,
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    })
  let response = await send().catch(() => undefined)
  if (!response) {
    await startSupervisor(paths)
    response = await send()
  }
  const value = (await response.json()) as T & { error?: string }
  if (!response.ok)
    throw new Error(value.error ?? `db ${path}: ${response.status}`)
  return value
}

/** Starts `hermitbox db serve` in the background, its output to the state directory's log. */
async function startSupervisor(paths: DbPaths) {
  mkdirSync(dirname(paths.log), { recursive: true, mode: 0o700 })
  const log = openSync(paths.log, 'a', 0o600)
  const [program, ...self] = selfCommand()
  spawn(program as string, [...self, 'db', 'serve'], {
    detached: true,
    stdio: ['ignore', log, log],
  }).unref()
  const until = Date.now() + START_WAIT_MS
  while (Date.now() < until) {
    if (existsSync(paths.socket)) {
      const answered = await fetch('http://db/health', {
        unix: paths.socket,
      }).catch(() => undefined)
      if (answered?.ok) return
    }
    await Bun.sleep(START_POLL_MS)
  }
  throw new Error(`The database supervisor did not start; see ${paths.log}`)
}

/** Runs the supervisor in the foreground and answers the verbs on its socket. */
async function serve(paths: DbPaths) {
  // One supervisor per user: it holds this lock until it exits, and only the holder may touch
  // the control socket.
  let release: () => void
  try {
    release = acquireLifecycle(paths.lock)
  } catch {
    console.error(`A database supervisor is already running on ${paths.socket}`)
    return
  }
  await rm(paths.socket, { force: true })
  // What a client makes it print stays bounded, and so does the log (`db-log.ts`).
  bound(paths.log)
  const supervisor = new Supervisor(paths, idleMs())
  try {
    await supervisor.start()
  } catch (error) {
    release()
    throw error
  }
  const server = Bun.serve({
    unix: paths.socket,
    fetch: (request) => route(supervisor, request),
  })
  const stop = async () => {
    server.stop(true)
    await supervisor.stop()
    await rm(paths.socket, { force: true })
    process.exit(0)
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  console.error(
    `hermitbox db: ${supervisor.list().length} database(s) on ${paths.socket}`,
  )
  await new Promise(() => undefined)
}

async function route(supervisor: Supervisor, request: Request) {
  const { pathname } = new URL(request.url)
  const body = (await request.json().catch(() => ({}))) as Record<
    string,
    string | undefined
  >
  const named = pathname.match(/^\/db\/([^/]+)(\/sleep)?$/)
  const name = named ? decodeURIComponent(named[1] as string) : ''
  try {
    if (pathname === '/health') return Response.json({ ok: true })
    if (pathname === '/db') return Response.json(supervisor.list())
    if (pathname === '/create' && request.method === 'POST')
      return Response.json(await supervisor.create(body.name ?? ''))
    if (pathname === '/fork' && request.method === 'POST')
      return Response.json(
        await supervisor.fork(body.from ?? '', body.to ?? ''),
      )
    if (named?.[2] && request.method === 'POST')
      return Response.json(await supervisor.sleep(name))
    if (named && request.method === 'DELETE')
      return Response.json(await supervisor.rm(name))
    if (named) return Response.json(supervisor.get(name))
    return Response.json(
      { error: 'No such call' },
      { status: StatusCodes.NOT_FOUND },
    )
  } catch (error) {
    const status =
      error instanceof NotFound
        ? StatusCodes.NOT_FOUND
        : error instanceof Conflict
          ? StatusCodes.CONFLICT
          : StatusCodes.BAD_REQUEST
    return Response.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status },
    )
  }
}
