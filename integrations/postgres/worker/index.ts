// SPDX-License-Identifier: Apache-2.0
/**
 * hermitbox-db: the Worker that `hermitbox db link cloudflare` puts in the user's own Cloudflare
 * account, one Durable Object per database (`database.ts`). Only the user's CLI may manage
 * databases: every `/v1` call carries `Authorization: Bearer <HERMITBOX_DB_KEY>`, a secret the
 * CLI made at link time. A bridge (`../bridge.ts`) reaches one database at `/wire` with that
 * database's own token in `Sec-WebSocket-Protocol`, never the key.
 *
 *   GET    /v1/health                    the Worker's version
 *   GET    /v1/databases                 every database
 *   POST   /v1/databases {name}          make one
 *   GET    /v1/databases/<name>          one, with its bridge token
 *   POST   /v1/databases/<name>/fork {to}
 *   POST   /v1/databases/<name>/sleep
 *   DELETE /v1/databases/<name>
 *
 * Not for anything a visitor reaches: it serves no page and admits no one but the key's holder.
 */
import { tokenOf } from '../src/wire.ts'
import { Catalog } from './catalog.ts'
import { type Policy, PostgresDatabase } from './database.ts'
import { WORKER_VERSION } from './version.ts'

const MIB = 1024 * 1024
const SECOND_MS = 1000

/** A development database: one backend, 128 MB, as `docs/guides/databases.md` promises. */
export class Database extends PostgresDatabase {
  protected readonly policy: Policy = {
    idleMs: 120 * SECOND_MS,
    storedBytes: 1024 * MIB,
    statementBytes: MIB,
    wireFrameBytes: MIB,
    rowsShown: 1000,
    initialMemory: 32 * MIB,
  }
}

export { Catalog }

export interface Env {
  DATABASE: DurableObjectNamespace<Database>
  CATALOG: DurableObjectNamespace<Catalog>
  /** The CLI's key, set at link time (`hermitbox db link cloudflare`). */
  HERMITBOX_DB_KEY?: string
}

/** The same names `hermitbox db` takes locally (`cli/src/db-store.ts`). */
const NAME = /^[a-z][a-z0-9-]{0,62}$/

function json(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  })
}

function refuse(message: string, status: number) {
  return json({ error: message }, status)
}

function authorized(request: Request, env: Env) {
  const key = env.HERMITBOX_DB_KEY
  const given = (request.headers.get('Authorization') ?? '').replace(
    /^Bearer /,
    '',
  )
  if (!key) return false
  const a = new TextEncoder().encode(given)
  const b = new TextEncoder().encode(key)
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b)
}

const catalog = (env: Env) => env.CATALOG.get(env.CATALOG.idFromName('catalog'))
const database = (env: Env, name: string) =>
  env.DATABASE.get(env.DATABASE.idFromName(`db/${name}`))

async function view(env: Env, name: string) {
  const entry = await catalog(env).get(name)
  if (!entry) return undefined
  const db = database(env, name)
  return { ...entry, ...(await db.stats()), token: await db.wireToken() }
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname === '/wire') {
    const given = tokenOf(request)
    if (!given.ok) return refuse(given.reason, 400)
    let id: DurableObjectId
    try {
      id = env.DATABASE.idFromString(given.token.split('.')[0] ?? '')
    } catch {
      return refuse('No such database, or a wrong token.', 403)
    }
    return env.DATABASE.get(id).fetch(request)
  }
  if (!url.pathname.startsWith('/v1/')) return refuse('Not found', 404)
  if (!authorized(request, env)) return refuse('A wrong or missing key.', 401)
  if (url.pathname === '/v1/health') return json({ version: WORKER_VERSION })
  const body = (await request.json().catch(() => ({}))) as {
    name?: unknown
    to?: unknown
  }
  if (url.pathname === '/v1/databases') {
    if (request.method === 'GET') return json(await catalog(env).list())
    if (request.method !== 'POST') return refuse('GET or POST', 405)
    const name = String(body.name ?? '')
    if (!NAME.test(name)) return refuse(`Not a database name: ${name}`, 400)
    if (!(await catalog(env).claim(name, null)))
      return refuse(`${name} already exists`, 409)
    try {
      await database(env, name).create()
    } catch (error) {
      await catalog(env).release(name)
      throw error
    }
    return json(await view(env, name), 201)
  }
  const named = url.pathname.match(
    /^\/v1\/databases\/([a-z][a-z0-9-]{0,62})(\/fork|\/sleep)?$/,
  )
  if (!named) return refuse('Not found', 404)
  const name = named[1] as string
  if (!(await catalog(env).get(name)))
    return refuse(`No database called ${name}`, 404)
  if (!named[2] && request.method === 'GET') return json(await view(env, name))
  if (!named[2] && request.method === 'DELETE') {
    await database(env, name).destroy()
    await catalog(env).release(name)
    return json({ name, deleted: true })
  }
  if (named[2] === '/sleep' && request.method === 'POST')
    return json({ name, ...(await database(env, name).sleep()) })
  if (named[2] === '/fork' && request.method === 'POST') {
    const to = String(body.to ?? '')
    if (!NAME.test(to)) return refuse(`Not a database name: ${to}`, 400)
    if (!(await catalog(env).claim(to, name)))
      return refuse(`${to} already exists`, 409)
    const child = database(env, to)
    try {
      await database(env, name).fork(child)
    } catch (error) {
      await child.discard().catch(() => undefined)
      await catalog(env).release(to)
      throw error
    }
    return json(await view(env, to), 201)
  }
  return refuse('Not found', 404)
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env)
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error), 500)
    }
  },
}
