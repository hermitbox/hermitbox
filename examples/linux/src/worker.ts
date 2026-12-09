// SPDX-License-Identifier: Apache-2.0
/**
 * The Linux demo's Worker: it serves the page, gives each visitor a session (a Durable Object,
 * named by a cookie), checks Turnstile before a session makes its first machine, and passes the
 * page's calls and terminal sockets to that session.
 *
 * Parts (`src/`): `worker.ts` routes; `session.ts` is a visitor's session; `timeline.ts` is what
 * a visitor holds; `capacity.ts` holds the limits across sessions; `limits.ts` is their
 * arithmetic; `hermitbox.ts` calls Hermitbox's API; `frames.ts` is the terminal's frames;
 * `turnstile.ts` checks a token; `runtime.ts` types the Workers runtime.
 */

import { StatusCodes } from 'http-status-codes'
import { MINUTE_S } from '../../../control/src/durations.ts'
import { readLimits } from './limits.ts'
import type { Env, Namespace, ObjectId } from './runtime.ts'
import { verifyTurnstile } from './turnstile.ts'

export { Capacity } from './capacity.ts'
export { LinuxSession } from './session.ts'

/** `__Host-`: a cookie only this host can set, with no Domain, so a sibling site under the same
 * domain can't plant a session of its own. */
const COOKIE = '__Host-linux_session'

/** The verbs a page may call, each with a JSON body. */
const VERBS = new Set(['snapshot', 'rewind', 'fork', 'sleep', 'close', 'reset'])

/** The session the cookie names, or a new one; a cookie that isn't an object id, or more than
 * one, starts over. */
export function sessionId(
  request: Request,
  sessions: Namespace,
): { id: ObjectId; fresh: boolean } {
  const cookie = request.headers.get('cookie') ?? ''
  const named = cookie
    .split(';')
    .map((part) => part.trim().split('='))
    .filter(([name]) => name === COOKIE)
    .map(([, value]) => value)
  if (named.length === 1 && named[0])
    try {
      return { id: sessions.idFromString(named[0]), fresh: false }
    } catch {
      // Not one of ours; make another.
    }
  return { id: sessions.newUniqueId(), fresh: true }
}

/** A call from another site can't drive a visitor's session: every call but reading the state
 * comes from the page's own origin, which a browser names on a POST and on a socket. An image or a
 * link from another page sends a GET with no origin, and is refused. */
export function sameOrigin(request: Request, verb: string) {
  if (verb === 'state') return true
  return request.headers.get('origin') === new URL(request.url).origin
}

/** What the page says about a machine and how long it is kept. */
export function publicLimits(env: Env) {
  const limits = readLimits(env)
  return {
    cpuMillis: limits.cpuMillis,
    memoryMb: limits.memoryMb,
    pidsLimit: limits.pidsLimit,
    running: limits.running,
    snapshots: limits.snapshots,
    idleMinutes: Math.round(limits.idleS / MINUTE_S),
    keepS: limits.keepS,
    maxAgeS: limits.maxAgeS,
    network: 'none',
  }
}

function failure(status: number, code: string, message: string) {
  return Response.json({ error: { code, message, details: null } }, { status })
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname === '/api/config')
    return Response.json({
      turnstileSiteKey: env.TURNSTILE_SITE_KEY,
      limits: publicLimits(env),
    })
  if (url.pathname === '/api/capacity')
    return env.CAPACITY.get(env.CAPACITY.idFromName('global')).fetch(
      new Request('https://capacity/status', { method: 'POST' }),
    )
  if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request)
  const verb = url.pathname.slice('/api/'.length)
  if (!sameOrigin(request, verb))
    return failure(
      StatusCodes.FORBIDDEN,
      'cross_origin',
      'Calls come from the page',
    )
  const { id, fresh } = sessionId(request, env.SESSIONS)
  // A verb changes the session, so it is a POST; a socket is a GET's upgrade.
  const method = verb === 'state' || verb === 'terminal' ? 'GET' : 'POST'
  if (request.method !== method)
    return failure(
      StatusCodes.METHOD_NOT_ALLOWED,
      'method',
      `Call ${verb} with ${method}`,
    )
  const address = request.headers.get('cf-connecting-ip') ?? ''
  let body = ''
  if (verb === 'start') {
    const { token } = (await request.json().catch(() => ({}))) as {
      token?: string
    }
    if (!(await verifyTurnstile(env.TURNSTILE_SECRET, token, address)))
      return failure(
        StatusCodes.FORBIDDEN,
        'turnstile',
        'The check that you are a person did not pass',
      )
  } else if (verb === 'state' || verb === 'terminal') {
    // Read the session, or open a terminal: no body.
  } else if (VERBS.has(verb)) body = await request.text()
  else return failure(StatusCodes.NOT_FOUND, 'not_found', 'No such call')
  // A visitor with no cookie has nothing to read or change yet.
  if (fresh && verb !== 'start')
    return verb === 'state'
      ? Response.json({
          keepUntil: null,
          machines: [],
          snapshots: [],
          entries: [],
        })
      : failure(StatusCodes.NOT_FOUND, 'no_machine', 'You have no machine yet')
  const inner = new Request(`https://session/${verb}${url.search}`, {
    method: request.method,
    headers: {
      'x-linux-session': id.toString(),
      'x-linux-address': address,
      ...(verb === 'terminal'
        ? { upgrade: request.headers.get('upgrade') ?? '' }
        : {}),
    },
    body: request.method === 'GET' ? undefined : body,
  })
  const response = await env.SESSIONS.get(id).fetch(inner)
  if (!fresh) return response
  const answered = new Response(response.body, response)
  answered.headers.append(
    'set-cookie',
    `${COOKIE}=${id.toString()}; Path=/; Max-Age=${readLimits(env).maxAgeS}; HttpOnly; Secure; SameSite=Strict`,
  )
  return answered
}

/** No other page may frame this one, so none can lay a decoy over its buttons; the page's own
 * files say the same in `public/_headers`. A socket's answer is passed on as it is. */
export async function unframed(response: Response) {
  if (response.status === StatusCodes.SWITCHING_PROTOCOLS) return response
  const answered = new Response(response.body, response)
  answered.headers.set('content-security-policy', "frame-ancestors 'none'")
  answered.headers.set('x-frame-options', 'DENY')
  return answered
}

export default {
  async fetch(request: Request, env: Env) {
    return unframed(await route(request, env))
  },
}
