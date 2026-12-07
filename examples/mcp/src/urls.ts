/**
 * Personal MCP URLs: one click on the page (and a Turnstile check) makes a
 * sign-in, its machine, and a URL whose path carries a secret, so a client
 * adds it with no OAuth. The gate keeps a SHA-256 of the secret, never the
 * secret; the URL lives as long as the sign-in, renewed with it on use. Not for the OAuth URL
 * (worker.ts, authorize.ts), which stays for clients that sign in.
 */
import { verifyTurnstile } from './authorize.ts'
import type { Env } from './env.ts'
import { digest } from './gate.ts'
import { random } from './machine.ts'
import type { SignIn } from './server.ts'

import { personalSecret } from './path.ts'

export { personalSecret }

/** The sign-in a personal URL's secret stands for, while it lives. */
export async function signInFor(
  env: Env,
  secret: string,
): Promise<SignIn | null> {
  const gate = env.GATE.get(env.GATE.idFromName('gate'))
  return gate.byUrl(await digest(secret), Date.now())
}

/** POST /api/urls: a Turnstile token in, a personal URL and its machine out. */
export async function makeUrl(request: Request, env: Env): Promise<Response> {
  const address = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  const { token } = (await request.json().catch(() => ({}))) as {
    token?: unknown
  }
  if (typeof token !== 'string' || !token)
    return Response.json({ error: 'a Turnstile token is needed' }, { status: 400 })
  if (!(await verifyTurnstile(env, token, address)))
    return Response.json(
      { error: 'The check that you are a person failed. Reload and try again.' },
      { status: 403 },
    )
  const owner = random(16)
  const machine = random(16)
  const secret = random(32)
  const now = Date.now()
  const gate = env.GATE.get(env.GATE.idFromName('gate'))
  const admission = await gate.signIn(machine, owner, address, now)
  if (!admission.ok)
    return Response.json({ error: admission.reason }, { status: 429 })
  const { until } = admission
  const name = `mcp-${machine.slice(0, 4)}`
  await env.MACHINE.get(env.MACHINE.idFromName(machine)).create({
    id: machine,
    name,
    owner,
    expiresAt: until,
  })
  await gate.keepUrl(await digest(secret), owner, machine, until)
  const url = new URL(`/u/${secret}/mcp`, request.url).toString()
  return Response.json({ url, name, expiresAt: until })
}

/** POST /api/urls/alive: whether the personal URL in the body still lives,
 * for the page that kept it. Asking isn't a use: it renews nothing. */
export async function urlAlive(request: Request, env: Env): Promise<Response> {
  const { url } = (await request.json().catch(() => ({}))) as { url?: unknown }
  const secret =
    typeof url === 'string' && URL.canParse(url)
      ? personalSecret(new URL(url).pathname)
      : null
  const alive = secret !== null && (await signInFor(env, secret)) !== null
  return Response.json({ alive }, { headers: { 'Cache-Control': 'no-store' } })
}
