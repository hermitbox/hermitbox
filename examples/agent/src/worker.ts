// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Worker in front of the demo: it serves the page, makes an agent after a
 * Turnstile check and the gate's limits, and passes each page's WebSocket to
 * its agent's Durable Object. The agent itself is in session.ts.
 *
 * Not for the sandbox or the model: session.ts, computer.ts and tools.ts.
 */
import { StatusCodes } from 'http-status-codes'
import type { Env } from './env.ts'
import { bounds, deadlines, limits } from './limits.ts'
import { isCheckKey, verifyTurnstile } from './turnstile.ts'

export { Gate } from './gate.ts'
export { AgentSession } from './session.ts'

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

function agent(env: Env, id: string) {
  return env.AGENTS.get(env.AGENTS.idFromName(id))
}

async function makeAgent(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { token?: unknown }
  const address = request.headers.get('CF-Connecting-IP') ?? ''
  const person =
    (await isCheckKey(
      env.AGENT_CHECK_KEY,
      request.headers.get('x-agent-check'),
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
  const id = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  const now = Date.now()
  const admission = await gate(env).admit(id, address || 'unknown', now)
  if (!admission.ok)
    return json({ error: admission.reason }, StatusCodes.TOO_MANY_REQUESTS)
  const name = `agent-${id.slice(0, 4)}`
  try {
    const { ms } = await agent(env, id).create({
      id,
      name,
      createdAt: now,
      ...deadlines(now, admission.maxAt),
    })
    return json({ id, name, ms })
  } catch (error) {
    await gate(env).release(id)
    return json(
      {
        error: `The computer for your agent couldn't be made: ${error instanceof Error ? error.message : String(error)}. Try again in a minute.`,
      },
      StatusCodes.SERVICE_UNAVAILABLE,
    )
  }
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
  if (url.pathname === '/api/agents' && request.method === 'POST')
    return makeAgent(request, env)
  const route = url.pathname.match(/^\/api\/agents\/([^/]+)(\/socket)?$/)
  if (route) {
    const id = route[1] as string
    // Only an agent the gate made and that hasn't ended is reached: an id
    // nobody made leaves no Durable Object behind.
    if (!ID.test(id) || !(await gate(env).known(id, Date.now())))
      return json({ error: 'no such agent' }, StatusCodes.NOT_FOUND)
    const stub = agent(env, id)
    if (route[2]) return stub.fetch(request)
    if (request.method === 'DELETE') {
      await stub.remove()
      return json({ deleted: id })
    }
    const status = await stub.status()
    return status
      ? json(status)
      : json({ error: 'no such agent' }, StatusCodes.NOT_FOUND)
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
