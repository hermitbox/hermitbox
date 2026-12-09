// SPDX-License-Identifier: Apache-2.0
/**
 * The box demo's Worker: it serves the page, finds each visitor's computer (a Durable Object
 * named by a cookie that lasts as long as the computer may), checks Turnstile before a computer is
 * made, and passes the page's calls and terminal socket to it.
 *
 * Parts (`src/`): `worker.ts` routes; `computer.ts` is a visitor's computer; `capacity.ts` holds
 * the caps across computers; `limits.ts` is their arithmetic; `hermitbox.ts` calls Hermitbox's
 * API; `serve.ts` serves a port through the SDK; `inside.ts` is what runs in the computer;
 * `frames.ts` is the terminal's frames; `turnstile.ts` checks a token; `runtime.ts` types the
 * Workers runtime.
 */

import { StatusCodes } from 'http-status-codes'
import { type Limits, readLimits } from './limits.ts'
import type { Env, Namespace, ObjectId } from './runtime.ts'
import { verifyTurnstile } from './turnstile.ts'

export { Capacity } from './capacity.ts'
export { Computer } from './computer.ts'

/** `__Host-`: the browser takes it only from this host, over HTTPS, for every path, so a page on
 * a sibling subdomain can't set it and send a visitor into a computer of its choosing. */
const COOKIE = '__Host-box_computer'
const CALLS = new Set(['sleep', 'serve', 'unserve', 'delete'])

/** The computer the cookie names, if it names one of ours. */
export function computerId(
  request: Request,
  computers: Namespace,
): ObjectId | undefined {
  const cookie = request.headers.get('cookie') ?? ''
  const named = cookie
    .split(';')
    .map((part) => part.trim().split('='))
    .find(([name]) => name === COOKIE)?.[1]
  if (!named) return undefined
  try {
    return computers.idFromString(named)
  } catch {
    return undefined
  }
}

/** The cookie that names a computer, kept as long as the computer may be. */
export function cookie(id: ObjectId, limits: Limits) {
  return `${COOKIE}=${id.toString()}; Path=/; Max-Age=${limits.maxAgeS}; HttpOnly; Secure; SameSite=Strict`
}

/** A read from another site is refused: the page's own origin, or none, as a same-origin GET may
 * send. */
export function sameOrigin(request: Request) {
  const origin = request.headers.get('origin')
  return origin === null || origin === new URL(request.url).origin
}

/** A call that changes a computer, or opens its terminal, comes from the page itself: a POST, or
 * the terminal's WebSocket, with the page's own origin. A link, an image or a form on another
 * site, even one on a sibling subdomain whose requests carry the cookie, can't make one. */
export function fromPage(request: Request, verb: string) {
  const method = verb === 'terminal' ? 'GET' : 'POST'
  return (
    request.method === method &&
    request.headers.get('origin') === new URL(request.url).origin
  )
}

/** What the page says about the limits. */
export function publicLimits(env: Env) {
  const limits = readLimits(env)
  return {
    memoryMb: limits.memoryMb,
    cpuMillis: limits.cpuMillis,
    ports: limits.ports,
    keepS: limits.keepS,
    maxAgeS: limits.maxAgeS,
    leaveS: limits.leaveS,
    awake: limits.awake,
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
      new Request('https://capacity/status'),
    )
  if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request)
  if (!sameOrigin(request))
    return failure(
      StatusCodes.FORBIDDEN,
      'cross_origin',
      'Calls come from the page',
    )
  const verb = url.pathname.slice('/api/'.length)
  if (verb !== 'state' && !fromPage(request, verb))
    return failure(
      StatusCodes.FORBIDDEN,
      'not_from_page',
      'Calls that change a computer come from its page',
    )
  const address = request.headers.get('cf-connecting-ip') ?? ''
  let id = computerId(request, env.COMPUTERS)
  let fresh = false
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
    if (!id) {
      id = env.COMPUTERS.newUniqueId()
      fresh = true
    }
  } else if (verb === 'state') {
    if (!id) return Response.json({ computer: null })
  } else if (verb !== 'terminal' && !CALLS.has(verb))
    return failure(StatusCodes.NOT_FOUND, 'not_found', 'No such call')
  if (!id)
    return failure(
      StatusCodes.NOT_FOUND,
      'no_computer',
      'You have no computer here yet',
    )
  const inner = new Request(`https://computer/${verb}`, {
    method: request.method,
    headers: {
      'x-box-computer': id.toString(),
      'x-box-address': address,
      ...(verb === 'terminal'
        ? { upgrade: request.headers.get('upgrade') ?? '' }
        : {}),
    },
    body:
      request.method === 'GET' || verb === 'start'
        ? undefined
        : await request.text(),
  })
  const response = await env.COMPUTERS.get(id).fetch(inner)
  if (!fresh || !response.ok) return response
  const answered = new Response(response.body, response)
  answered.headers.append('set-cookie', cookie(id, readLimits(env)))
  return answered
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
  async fetch(request: Request, env: Env) {
    return unframed(await route(request, env))
  },
}
