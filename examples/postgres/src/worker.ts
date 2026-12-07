// SPDX-License-Identifier: Apache-2.0
/**
 * The Worker in front of the demo: it serves the console, admits a visitor
 * after a Turnstile check and the gate's limits, and passes each statement,
 * sleep and fork to the database's Durable Object. A visitor is a random id,
 * made on their click and kept in the page's address, so the same address
 * finds their databases again; it comes in the `Hermitbox-Visitor` header,
 * never a cookie, and their databases are objects named after it.
 */

import { tokenOf } from '../../../integrations/postgres/src/wire.ts'
import { Database } from './database.ts'
import type { Env } from './env.ts'
import { Gate } from './gate.ts'
import { bounds, limits } from './limits.ts'

export { Database, Gate }

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const VISITOR_HEADER = 'Hermitbox-Visitor'
const VISITOR = /^[0-9a-f]{32}$/
/** A database name: what psql would take unquoted, short. */
const NAME = /^[a-z][a-z0-9_-]{0,30}$/
const FIRST = 'dev'

function json(body: unknown, status = 200, headers: HeadersInit = {}) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', ...headers },
  })
}

function refuse(message: string, status: number) {
  return json({ ok: false, error: { message } }, status)
}

async function verifyTurnstile(env: Env, token: string, address: string) {
  const form = new FormData()
  form.append('secret', env.TURNSTILE_SECRET)
  form.append('response', token)
  form.append('remoteip', address)
  const answer = await fetch(SITEVERIFY, { method: 'POST', body: form })
  const outcome = (await answer.json()) as { success?: boolean }
  return outcome.success === true
}

function visitorOf(request: Request): string | undefined {
  const found = request.headers.get(VISITOR_HEADER) ?? ''
  return VISITOR.test(found) ? found : undefined
}

function database(env: Env, visitor: string, name: string) {
  return env.DATABASE.get(env.DATABASE.idFromName(`${visitor}/${name}`))
}

const gate = (env: Env) => env.GATE.get(env.GATE.idFromName('gate'))

async function start(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { token?: unknown }
  const address = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (
    typeof body.token !== 'string' ||
    !(await verifyTurnstile(env, body.token, address))
  )
    return refuse(
      'The check that you are a person failed. Reload and try again.',
      403,
    )
  const visitor = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  const now = Date.now()
  const admission = await gate(env).admit(visitor, address, now)
  if (!admission.ok) return refuse(admission.reason, 429)
  const claimed = await gate(env).claim(visitor, FIRST, now)
  if (!claimed.ok) return refuse(claimed.reason, 503)
  const expiresAt = Math.min(now + limits.lifetimeMs, claimed.until)
  await database(env, visitor, FIRST).create(expiresAt)
  await database(env, visitor, FIRST).own(visitor)
  return json({ ok: true, visitor, databases: [FIRST], expiresAt })
}

/** A database object's id, as `DurableObjectId.toString()` writes it. */
const OBJECT_ID = /^[0-9a-f]{64}$/

/**
 * A bridge's WebSocket, to the database its token names. The token, not a
 * cookie, admits it (a bridge runs in a sandbox, not in the visitor's
 * browser), and it comes in Sec-WebSocket-Protocol (`src/wire.ts`).
 */
function wire(request: Request, env: Env): Promise<Response> {
  const offered = tokenOf(request)
  if (!offered.ok) return Promise.resolve(refuse(offered.reason, 403))
  const id = offered.token.split('.')[0]
  if (!OBJECT_ID.test(id))
    return Promise.resolve(refuse('No such database, or a wrong token.', 403))
  return env.DATABASE.get(env.DATABASE.idFromString(id)).fetch(request)
}

type Body = { db?: unknown; sql?: unknown; from?: unknown; to?: unknown }

async function act(
  path: string,
  request: Request,
  env: Env,
  visitor: string,
): Promise<Response> {
  const now = Date.now()
  const ends = await gate(env).use(visitor, now)
  const held: string[] = ends ? await gate(env).databases(visitor, now) : []
  // A visitor whose databases have all ended, by disuse or by age, is told to get new ones.
  if (!ends || held.length === 0)
    return refuse('Your databases have ended. Reload for new ones.', 410)
  const expiresAt = ends.last
  // Every call is a use: the gate moved every database the visitor holds, and the last ends at
  // `expiresAt`.
  if (path === '/api/databases')
    return json({ ok: true, databases: held, expiresAt })
  if (path === '/api/conninfo') {
    const body = (await request.json().catch(() => ({}))) as Body
    const db =
      typeof body.db === 'string' && held.includes(body.db)
        ? body.db
        : undefined
    if (!db) return refuse('No such database.', 404)
    const token = await database(env, visitor, db).wireToken()
    const url = new URL('/api/wire', request.url)
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
    return json({ ok: true, url: url.toString(), token, expiresAt })
  }
  const body = (await request.json().catch(() => ({}))) as Body
  const named = (value: unknown) =>
    typeof value === 'string' && held.includes(value) ? value : undefined
  // A name the visitor held that is gone: one past its maximum age says so.
  const missing = async (value: unknown, otherwise: string) => {
    const why =
      typeof value === 'string'
        ? await gate(env).ended(visitor, value, now)
        : undefined
    return why ? refuse(why, 409) : refuse(otherwise, 404)
  }
  if (path === '/api/sql' || path === '/api/sleep' || path === '/api/stats') {
    const db = named(body.db)
    if (!db) return missing(body.db, 'No such database.')
    const stub = database(env, visitor, db)
    if (path === '/api/sleep')
      return json({ ok: true, ...(await stub.sleep()) })
    if (path === '/api/stats')
      return json({ ok: true, ...(await stub.stats()) })
    if (typeof body.sql !== 'string') return refuse('No statement.', 400)
    return json(await stub.run(body.sql))
  }
  if (path === '/api/fork') {
    const from = named(body.from)
    if (!from) return missing(body.from, 'No such database to fork.')
    if (typeof body.to !== 'string' || !NAME.test(body.to))
      return refuse(
        'A name is a lowercase letter, then letters, digits, - or _.',
        400,
      )
    const claim = await gate(env).claim(visitor, body.to, now)
    if (!claim.ok) return refuse(claim.reason, 409)
    try {
      const copied = await database(env, visitor, from).fork(
        database(env, visitor, body.to),
        Math.min(ends.idle, claim.until),
      )
      await database(env, visitor, body.to).own(visitor)
      return json({ ok: true, ...copied })
    } catch (error) {
      // What a failed fork copied goes before its name can be taken again.
      await database(env, visitor, body.to).discard()
      await gate(env).release(visitor, body.to)
      return refuse(
        error instanceof Error ? error.message : 'The fork failed.',
        409,
      )
    }
  }
  return refuse('Not found.', 404)
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/api/config')
      return json({
        siteKey: env.TURNSTILE_SITE_KEY,
        limits: { ...limits, maxAgeMs: bounds(env).maxAgeMs },
      })
    if (url.pathname === '/api/start' && request.method === 'POST')
      return start(request, env)
    if (url.pathname === '/api/wire') return wire(request, env)
    if (url.pathname.startsWith('/api/')) {
      const visitor = visitorOf(request)
      if (!visitor) return refuse('No databases yet.', 401)
      if (request.method !== 'POST') return refuse('Use POST.', 405)
      return act(url.pathname, request, env, visitor)
    }
    return env.ASSETS.fetch(request)
  },
}
