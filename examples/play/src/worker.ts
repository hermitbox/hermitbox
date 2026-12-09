// SPDX-License-Identifier: Apache-2.0
/**
 * The playground's Worker: it serves the page, gives each visitor a session (a Durable Object,
 * named by a cookie), checks Turnstile before a session makes its first sandbox, and passes the
 * page's calls and terminal sockets to that session. The sandbox work itself is `session.ts`'s;
 * the global cap and the per-address limit are `capacity.ts`'s.
 *
 * Parts (`src/`): `worker.ts` routes; `session.ts` is a visitor's session; `capacity.ts` holds the
 * limits across sessions; `limits.ts` is their arithmetic; `hermitbox.ts` calls Hermitbox's API;
 * `frames.ts` is the terminal's frames; `run.ts` is the Run button's throwaway run;
 * `turnstile.ts` checks a token; `runtime.ts` types the Workers runtime.
 */

import { StatusCodes } from 'http-status-codes'
import { HermitboxFailure } from './hermitbox.ts'
import { readLimits } from './limits.ts'
import { MAX_CODE_CHARS, readCode, runOnce } from './run.ts'
import type { Env, Namespace, ObjectId } from './runtime.ts'
import { verifyTurnstile } from './turnstile.ts'

export { Capacity } from './capacity.ts'
export { PlaySession } from './session.ts'

/** `__Host-`: a cookie only this host can set, with no Domain, so a sibling site under the same
 * domain can't plant a session of its own. */
const COOKIE = '__Host-play_session'
const VERBS = new Set([
  'sleep',
  'wake',
  'snapshot',
  'snapshots',
  'fork',
  'delete',
  'stats',
])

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

/** The Run button's frame, which any page may embed (`run.js`). */
const EMBED = new Set(['/embed', '/embed.html'])

/** No other page may frame this one, so none can lay a decoy over its buttons; the page's own
 * files say the same in `public/_headers`. The Run button's frame stays open to any page, and a
 * socket's answer is passed on as it is. */
export function unframed(response: Response, pathname: string) {
  if (response.status === StatusCodes.SWITCHING_PROTOCOLS) return response
  if (EMBED.has(pathname)) return response
  const answered = new Response(response.body, response)
  answered.headers.set('content-security-policy', "frame-ancestors 'none'")
  answered.headers.set('x-frame-options', 'DENY')
  return answered
}

/** The limits a visitor's sandbox gets, as the console's status line shows them. */
export function publicLimits(env: Env) {
  const limits = readLimits(env)
  return {
    cpuMillis: limits.cpuMillis,
    memoryMb: limits.memoryMb,
    pidsLimit: limits.pidsLimit,
    lifetimeS: limits.lifetimeS,
    abandonS: limits.abandonS,
    network: 'none',
  }
}

function failure(
  status: number,
  code: string,
  message: string,
  details?: unknown,
) {
  return Response.json(
    { error: { code, message, details: details ?? null } },
    { status },
  )
}

/** The Run button's call, from `embed.html` on this origin: Turnstile, then one throwaway run. */
async function run(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST')
    return failure(StatusCodes.METHOD_NOT_ALLOWED, 'method', 'A run is a POST')
  const address = request.headers.get('cf-connecting-ip') ?? ''
  const body = (await request.json().catch(() => ({}))) as {
    token?: string
    code?: unknown
  }
  const code = readCode(body.code)
  if (code === undefined)
    return failure(
      StatusCodes.BAD_REQUEST,
      'code',
      `The code is empty or longer than ${MAX_CODE_CHARS} characters`,
    )
  if (!(await verifyTurnstile(env.TURNSTILE_SECRET, body.token, address)))
    return failure(
      StatusCodes.FORBIDDEN,
      'turnstile',
      'The check that you are a person did not pass',
    )
  try {
    return Response.json(await runOnce(env, code, address))
  } catch (error) {
    if (error instanceof HermitboxFailure)
      return failure(
        error.status || StatusCodes.BAD_GATEWAY,
        error.code,
        error.message,
        error.details,
      )
    throw error
  }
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
      new Request('https://capacity/status'),
    )
  if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request)
  const verb = url.pathname.slice('/api/'.length)
  if (!sameOrigin(request, verb))
    return failure(
      StatusCodes.FORBIDDEN,
      'cross_origin',
      'Calls come from the page',
    )
  if (url.pathname === '/api/run') return run(request, env)
  // A verb changes the session, so it is a POST, as the page sends reading the state too; a
  // socket is a GET's upgrade.
  const method = verb === 'terminal' ? 'GET' : 'POST'
  if (request.method !== method)
    return failure(
      StatusCodes.METHOD_NOT_ALLOWED,
      'method',
      `Call ${verb} with ${method}`,
    )
  const { id, fresh } = sessionId(request, env.SESSIONS)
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
  else
    return failure(
      StatusCodes.NOT_FOUND,
      'not_found',
      'No such playground call',
    )
  const inner = new Request(`https://session/${verb}${url.search}`, {
    method: request.method,
    headers: {
      'x-play-session': id.toString(),
      'x-play-address': address,
      ...(verb === 'terminal'
        ? { upgrade: request.headers.get('upgrade') ?? '' }
        : {}),
    },
    body: request.method === 'GET' ? undefined : body,
  })
  const response = await env.SESSIONS.get(id).fetch(inner)
  if (!fresh || verb === 'terminal') return response
  const answered = new Response(response.body, response)
  answered.headers.append(
    'set-cookie',
    `${COOKIE}=${id.toString()}; Path=/; HttpOnly; Secure; SameSite=Strict`,
  )
  return answered
}

export default {
  async fetch(request: Request, env: Env) {
    return unframed(await route(request, env), new URL(request.url).pathname)
  },
}
