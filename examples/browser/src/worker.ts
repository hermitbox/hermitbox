/**
 * The Worker in front of the demo: it serves the page, makes browsers after a Turnstile check
 * and the gate's limits, and passes each request about a browser, its screen's socket included,
 * to its Durable Object. Everything else is in browser.ts.
 */
import type { Env } from './env.ts'
import { bounds, limits } from './limits.ts'

export { Browser } from './browser.ts'
export { Gate } from './gate.ts'

const ID = /^[0-9a-f]{32}$/
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  })
}

const gate = (env: Env) => env.GATE.get(env.GATE.idFromName('gate'))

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

async function makeBrowser(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { token?: unknown }
  const address = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (
    typeof body.token !== 'string' ||
    !(await verifyTurnstile(env, body.token, address))
  )
    return json(
      {
        error: 'The check that you are a person failed. Reload and try again.',
      },
      403,
    )
  const id = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  const now = Date.now()
  const admission = await gate(env).admit(id, address, now)
  if (!admission.ok) return json({ error: admission.reason }, 429)
  const { maxAt } = admission
  const expiresAt = Math.min(now + limits.lifetimeMs, maxAt)
  const name = `browser-${id.slice(0, 4)}`
  try {
    await env.BROWSERS.get(env.BROWSERS.idFromName(id)).create({
      id,
      name,
      createdAt: now,
      expiresAt,
      maxAt,
    })
  } catch (error) {
    await gate(env).gone(id)
    throw error
  }
  return json({ id, name, expiresAt })
}

async function answer(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname === '/api/config') {
    const { maxAgeDays, liveBrowsers } = bounds(env)
    return json({
      siteKey: env.TURNSTILE_SITE_KEY,
      limits: { ...limits, maxAgeDays, liveBrowsers },
    })
  }
  if (url.pathname === '/api/browsers' && request.method === 'POST')
    return makeBrowser(request, env)
  const match = url.pathname.match(/^\/api\/browsers\/([^/]+)(\/screen)?$/)
  if (match && request.method === 'GET') {
    const [, id, screen] = match
    if (!ID.test(id)) return json({ error: 'no such browser' }, 404)
    const stub = env.BROWSERS.get(env.BROWSERS.idFromName(id))
    if (screen) {
      // Only this site's own page may open a browser's screen.
      const origin = request.headers.get('Origin')
      if (origin && origin !== url.origin)
        return json({ error: 'not this site' }, 403)
      return stub.fetch(request)
    }
    const state = await stub.state()
    return state ? json(state) : json({ error: 'no such browser' }, 404)
  }
  if (url.pathname.startsWith('/api/')) return json({ error: 'not found' }, 404)
  return env.ASSETS.fetch(request)
}

/** No other page may frame this one, so none can lay a decoy over its buttons; the page's own
 * files say the same in `public/_headers`. A screen's socket is passed on as it is. */
export function unframed(response: Response) {
  if (response.webSocket) return response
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
