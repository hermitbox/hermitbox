/**
 * The Worker in front of the demo: it serves the page, makes agents after a
 * Turnstile check and the gate's limits, and passes each page's WebSocket to
 * its agent. Everything else is in agent.ts.
 */
import { routeAgentRequest } from 'agents'
import type { Env } from './env.ts'
import { forkAgent } from './fork.ts'
import { bounds, deadlines, limits } from './limits.ts'
import { checkIsolation, IsolationRefused } from './linux/linux.ts'

export { LinuxAgent } from './agent.ts'
export { Gate } from './gate.ts'

const ID = /^[0-9a-f]{32}$/
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
/** The agents SDK's address for one agent: /agents/<class, kebab-case>/<name>. */
const AGENT_PATH = /^\/agents\/linux-agent\/([^/]+)$/

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  })
}

async function verifyTurnstile(
  env: Env,
  token: string,
  address: string,
): Promise<boolean> {
  const form = new FormData()
  form.append('secret', env.TURNSTILE_SECRET)
  form.append('response', token)
  form.append('remoteip', address)
  const answer = await fetch(SITEVERIFY, { method: 'POST', body: form })
  const outcome = (await answer.json()) as { success?: boolean }
  return outcome.success === true
}

function gate(env: Env) {
  return env.GATE.get(env.GATE.idFromName('gate'))
}

async function makeAgent(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as {
    token?: unknown
    isolation?: unknown
  }
  // Asked for stronger isolation than this demo has: refused, naming why.
  if (body.isolation !== undefined) {
    try {
      checkIsolation(String(body.isolation))
    } catch (error) {
      if (error instanceof IsolationRefused)
        return json({ error: error.message }, 422)
      throw error
    }
  }
  const address = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (
    typeof body.token !== 'string' ||
    !(await verifyTurnstile(env, body.token, address))
  ) {
    return json(
      {
        error: 'The check that you are a person failed. Reload and try again.',
      },
      403,
    )
  }
  const id = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  const now = Date.now()
  const admission = await gate(env).admit(id, address, now)
  if (!admission.ok) return json({ error: admission.reason }, 429)
  const { expiresAt, maxAt } = deadlines(now, admission.maxAt)
  const name = `agent-${id.slice(0, 4)}`
  try {
    await env.LinuxAgent.get(env.LinuxAgent.idFromName(id)).create({
      id,
      name,
      createdAt: now,
      expiresAt,
      maxAt,
    })
  } catch (error) {
    await gate(env).release(id)
    throw error
  }
  return json({ id, name, expiresAt })
}

/** Forks an agent (fork.ts), counted by the gate as a new agent. */
async function makeFork(
  request: Request,
  env: Env,
  from: string,
): Promise<Response> {
  const address = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  const id = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  const now = Date.now()
  const admission = await gate(env).admit(id, address, now)
  if (!admission.ok) return json({ error: admission.reason }, 429)
  // A fork that made no agent doesn't count against the caps.
  let forked: Awaited<ReturnType<typeof forkAgent>>
  try {
    forked = await forkAgent(env, from, id, {
      createdAt: now,
      ...deadlines(now, admission.maxAt),
    })
  } catch (error) {
    // The half-made fork deletes itself at its deadline.
    await gate(env).release(id)
    const why = error instanceof Error ? error.message : String(error)
    return json({ error: `The fork failed; nothing was made. ${why}` }, 503)
  }
  if (!forked.ok) {
    await gate(env).release(id)
    return json({ error: forked.error }, forked.status)
  }
  return json({ id: forked.id, name: forked.name })
}

/** Deletes an agent, its Linux and their rows now, instead of at its deadline. */
async function deleteAgent(env: Env, id: string): Promise<Response> {
  const stub = env.LinuxAgent.get(env.LinuxAgent.idFromName(id))
  if (!(await stub.status())) return json({ error: 'no such agent' }, 404)
  try {
    await stub.remove()
  } catch {
    // destroy() ends the object's isolate under the call; the rows are gone.
  }
  return json({ deleted: id })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/api/config') {
      const { maxAgeDays } = bounds(env)
      return json({
        siteKey: env.TURNSTILE_SITE_KEY,
        limits: { ...limits, maxAgeDays },
      })
    }
    if (url.pathname === '/api/agents' && request.method === 'POST') {
      return makeAgent(request, env)
    }
    const forkOf = url.pathname.match(/^\/api\/agents\/([^/]+)\/fork$/)
    if (forkOf && request.method === 'POST') {
      const from = forkOf[1]
      if (!ID.test(from) || !(await gate(env).known(from, Date.now())))
        return json({ error: 'no such agent' }, 404)
      return makeFork(request, env, from)
    }
    const status = url.pathname.match(/^\/api\/agents\/([^/]+)$/)
    const socket = url.pathname.match(AGENT_PATH)
    const id = (status ?? socket)?.[1]
    if (id !== undefined) {
      // Only an agent the gate made and that hasn't expired is woken: an id
      // nobody made leaves no Durable Object behind.
      if (!ID.test(id) || !(await gate(env).known(id, Date.now())))
        return json({ error: 'no such agent' }, 404)
      if (status && request.method === 'DELETE') return deleteAgent(env, id)
      if (status) {
        const s = await env.LinuxAgent.get(
          env.LinuxAgent.idFromName(id),
        ).status()
        return s ? json(s) : json({ error: 'no such agent' }, 404)
      }
      return (
        (await routeAgentRequest(request, env)) ??
        json({ error: 'not found' }, 404)
      )
    }
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/agents/'))
      return json({ error: 'not found' }, 404)
    return env.ASSETS.fetch(request)
  },
} satisfies ExportedHandler<Env>
