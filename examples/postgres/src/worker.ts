// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Worker in front of the demo: it serves the page, makes a database after
 * a Turnstile check and the gate's limits, forks one under the same limits,
 * and passes the page's other requests (its state, a query, a sleep, a
 * delete) to the database's Durable Object.
 *
 * Not for the sandbox or the database itself: database.ts and sandbox.ts.
 */
import { StatusCodes } from 'http-status-codes'
import type { Made } from './database.ts'
import type { Env } from './env.ts'
import { bounds, deadlines, limits } from './limits.ts'
import { password } from './password.ts'
import { isCheckKey, verifyTurnstile } from './turnstile.ts'

export { Database } from './database.ts'
export { Gate } from './gate.ts'

const ID = /^[0-9a-f]{32}$/
function json(body: unknown, status: number = StatusCodes.OK): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  })
}

function gate(env: Env) {
  return env.GATE.get(env.GATE.idFromName('gate'))
}

function database(env: Env, id: string) {
  return env.DATABASES.get(env.DATABASES.idFromName(id))
}

function hex(bytes: number) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/** Admits a new database for the request's address, and names it. */
async function admitted(
  request: Request,
  env: Env,
): Promise<{ ok: true; made: Made } | { ok: false; reason: string }> {
  const address = request.headers.get('CF-Connecting-IP') ?? ''
  const id = hex(16)
  const now = Date.now()
  const admission = await gate(env).admit(id, address || 'unknown', now)
  if (!admission.ok) return admission
  const made: Made = {
    id,
    name: `pg-${id.slice(0, 4)}`,
    password: password(),
    createdAt: now,
    ...deadlines(now, admission.maxAt),
  }
  return { ok: true, made }
}

/** Runs a make or a fork of an admitted database, giving its admission back
 * when it makes nothing. */
async function started(
  env: Env,
  made: Made,
  start: () => Promise<
    | { refused: false; ms: number }
    | { refused: true; status: number; reason: string }
  >,
) {
  try {
    const done = await start()
    if (done.refused) {
      await gate(env).release(made.id)
      return json({ error: done.reason }, done.status)
    }
    return json({ id: made.id, name: made.name, ms: done.ms })
  } catch (error) {
    await gate(env).release(made.id)
    await database(env, made.id)
      .abandon(made.id)
      .catch(() => undefined)
    return json(
      {
        error: `The database couldn't be made: ${error instanceof Error ? error.message : String(error)}. Try again in a minute.`,
      },
      StatusCodes.SERVICE_UNAVAILABLE,
    )
  }
}

async function makeDatabase(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { token?: unknown }
  const address = request.headers.get('CF-Connecting-IP') ?? ''
  const person =
    (await isCheckKey(
      env.POSTGRES_CHECK_KEY,
      request.headers.get('x-postgres-check'),
    )) ||
    (typeof body.token === 'string' &&
      (await verifyTurnstile(env.TURNSTILE_SECRET, body.token, address)))
  if (!person)
    return json(
      {
        error: 'The check that you are a person failed. Reload and try again.',
      },
      StatusCodes.FORBIDDEN,
    )
  const admission = await admitted(request, env)
  if (!admission.ok)
    return json({ error: admission.reason }, StatusCodes.TOO_MANY_REQUESTS)
  const made = admission.made
  return started(env, made, () => database(env, made.id).create(made))
}

async function forkDatabase(
  request: Request,
  env: Env,
  parentId: string,
): Promise<Response> {
  const parent = await database(env, parentId).source()
  if (!parent) return json({ error: 'no such database' }, StatusCodes.NOT_FOUND)
  const admission = await admitted(request, env)
  if (!admission.ok)
    return json({ error: admission.reason }, StatusCodes.TOO_MANY_REQUESTS)
  const made = admission.made
  return started(env, made, () =>
    database(env, made.id).createFork(made, parent),
  )
}

async function runSql(request: Request, env: Env, id: string) {
  const body = (await request.json().catch(() => ({}))) as { sql?: unknown }
  if (typeof body.sql !== 'string' || !body.sql.trim())
    return json({ error: 'Write some SQL first.' }, StatusCodes.BAD_REQUEST)
  if (body.sql.length > limits.sqlChars)
    return json(
      { error: `Keep it under ${limits.sqlChars} characters.` },
      StatusCodes.REQUEST_TOO_LONG,
    )
  const ran = await database(env, id).sql(body.sql)
  if (ran.refused) return json({ error: ran.reason }, ran.status)
  const { refused: _, ...answer } = ran
  return json(answer)
}

/** The routes under one database: `/api/databases/<id>[/<verb>]`. */
async function one(
  request: Request,
  env: Env,
  id: string,
  verb: string | undefined,
): Promise<Response> {
  const post = request.method === 'POST'
  if (verb === 'fork' && post) return forkDatabase(request, env, id)
  if (verb === 'sql' && post) return runSql(request, env, id)
  const stub = database(env, id)
  if (verb === 'sleep' && post) {
    const done = await stub.sleep()
    return done.refused
      ? json({ error: done.reason }, done.status)
      : json({ ms: done.ms })
  }
  if (verb === 'certificate' && request.method === 'GET') {
    const pem = await stub.certificate()
    return pem
      ? new Response(pem, {
          headers: { 'content-type': 'application/x-pem-file' },
        })
      : json({ error: 'no such database' }, StatusCodes.NOT_FOUND)
  }
  if (verb) return json({ error: 'not found' }, StatusCodes.NOT_FOUND)
  if (request.method === 'DELETE') {
    await stub.remove()
    return json({ deleted: id })
  }
  const status = await stub.status()
  return status
    ? json(status)
    : json({ error: 'no such database' }, StatusCodes.NOT_FOUND)
}

async function answer(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname === '/api/config') {
    const { maxAgeDays } = bounds(env)
    return json({
      siteKey: env.TURNSTILE_SITE_KEY,
      limits: { ...limits, maxAgeDays },
    })
  }
  if (url.pathname === '/api/databases' && request.method === 'POST')
    return makeDatabase(request, env)
  const route = url.pathname.match(/^\/api\/databases\/([^/]+)(?:\/(\w+))?$/)
  if (route) {
    const id = route[1] as string
    // Only a database the gate made and that hasn't ended is reached: an id
    // nobody made leaves no Durable Object behind.
    if (!ID.test(id) || !(await gate(env).known(id, Date.now())))
      return json({ error: 'no such database' }, StatusCodes.NOT_FOUND)
    return one(request, env, id, route[2])
  }
  if (url.pathname.startsWith('/api/'))
    return json({ error: 'not found' }, StatusCodes.NOT_FOUND)
  return env.ASSETS.fetch(request)
}

/** No other page may frame this one, so none can lay a decoy over its buttons; the page's own
 * files say the same in `public/_headers`. A socket's answer is passed on as it is. */
export function unframed(response: Response) {
  if (response.status === StatusCodes.SWITCHING_PROTOCOLS) return response
  const answered = new Response(response.body, response)
  answered.headers.set('content-security-policy', "frame-ancestors 'none'")
  answered.headers.set('x-frame-options', 'DENY')
  return answered
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return unframed(await answer(request, env))
  },
} satisfies ExportedHandler<Env>
