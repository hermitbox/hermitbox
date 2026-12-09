// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The MCP demo's Worker: a visitor gets an MCP URL of their own (`/u/<secret>/mcp`) with a
 * Hermitbox sandbox behind it, after a Turnstile check, and the page shows what their agent did
 * in it. Each URL is a `Visitor` object, named by a digest of its secret, so the secret itself is
 * kept nowhere but in the URL.
 *
 * Parts (`src/`): `worker.ts` routes; `visitor.ts` is one URL, serving Hermitbox's MCP server;
 * `scope.ts` keeps that server's requests to the URL's own sandboxes; `gate.ts` holds the limits
 * across URLs, `ledger.ts` decides from them and `limits.ts` gives their values; `urls.ts` makes
 * and reads a URL's secret; `feed.ts` turns calls into the page's lines;
 * `turnstile.ts` checks a token; `env.ts` types the bindings.
 */
import { StatusCodes } from 'http-status-codes'
import type { Env } from './env.ts'
import { digest } from './ledger.ts'
import { readLimits } from './limits.ts'
import { isCheckKey, verifyTurnstile } from './turnstile.ts'
import { newSecret, route } from './urls.ts'

export { Gate } from './gate.ts'
export { Visitor } from './visitor.ts'

const noStore = { 'cache-control': 'no-store' }

async function visitor(env: Env, secret: string) {
  return env.VISITOR.get(env.VISITOR.idFromName(await digest(secret)))
}

async function makeUrl(request: Request, env: Env) {
  const address = request.headers.get('cf-connecting-ip') ?? ''
  const { token } = (await request.json().catch(() => ({}))) as {
    token?: string
  }
  const passed =
    (await isCheckKey(env.MCP_CHECK_KEY, request.headers.get('x-mcp-check'))) ||
    (await verifyTurnstile(env.TURNSTILE_SECRET, token, address))
  if (!passed)
    return Response.json(
      {
        error: 'The check that you are a person failed. Reload and try again.',
      },
      { status: StatusCodes.FORBIDDEN },
    )
  const secret = newSecret()
  const refused = await (await visitor(env, secret)).create(
    await digest(secret),
    address,
  )
  if (refused)
    return Response.json(
      { error: refused },
      { status: StatusCodes.TOO_MANY_REQUESTS },
    )
  const url = new URL(`/u/${secret}/mcp`, request.url).toString()
  return Response.json({ url, secret }, { headers: noStore })
}

async function answer(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const found = route(url.pathname)
  if (found?.kind === 'mcp' || found?.kind === 'live')
    return (await visitor(env, found.secret)).fetch(request)
  if (found?.kind === 'view') {
    const view = await (await visitor(env, found.secret)).view()
    return view
      ? Response.json(view, { headers: noStore })
      : Response.json(
          { error: 'This URL has ended.' },
          { status: StatusCodes.NOT_FOUND, headers: noStore },
        )
  }
  if (url.pathname === '/api/urls' && request.method === 'POST')
    return makeUrl(request, env)
  if (url.pathname === '/api/config') {
    const limits = readLimits(env)
    return Response.json(
      {
        siteKey: env.TURNSTILE_SITE_KEY,
        image: env.MCP_IMAGE,
        limits: {
          idleS: limits.idleS,
          restS: limits.restS,
          keepS: limits.keepS,
          maxAgeS: limits.maxAgeS,
          sandboxes: limits.sandboxes,
          awake: limits.awake,
          perAddress: limits.perAddress,
        },
        awake: await env.GATE.get(env.GATE.idFromName('gate')).counts(),
      },
      { headers: noStore },
    )
  }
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
