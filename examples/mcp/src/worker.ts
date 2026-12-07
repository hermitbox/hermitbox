/**
 * The Worker: personal MCP URLs (`/u/<secret>/mcp`, urls.ts), made by one
 * click on the page, and one shared URL (`/mcp`) behind OAuth for clients
 * that sign in. The OAuth library serves discovery, client registration and
 * tokens; `/authorize` is the sign-in page (authorize.ts); each MCP request
 * builds the server for its sign-in (server.ts); everything else is the page.
 */
import { OAuthProvider } from '@cloudflare/workers-oauth-provider'
import { createMcpHandler } from 'agents/mcp/server'
import { answerConsent, askConsent } from './authorize.ts'
import type { Env } from './env.ts'
import { bounds, limits } from './limits.ts'
import { createServer, type SignIn } from './server.ts'
import { makeUrl, personalSecret, signInFor, urlAlive } from './urls.ts'

export { Gate } from './gate.ts'
export { Machine } from './machine.ts'

/** A request from sign-in `owner`: its machines, and its URL, are kept a day
 * from now. The request is served even when the renewal fails; the next one
 * tries again. */
async function used(env: Env, owner: string): Promise<void> {
  try {
    await env.GATE.get(env.GATE.idFromName('gate')).use(owner, Date.now())
  } catch (error) {
    console.error('renewal failed', error)
  }
}

const mcp: ExportedHandler<Env> = {
  async fetch(request, env, ctx) {
    const signIn = (ctx as ExecutionContext<SignIn>).props
    await used(env, signIn.owner)
    return createMcpHandler(() => createServer(env, signIn), {
      route: '/mcp',
    })(request, env, ctx)
  },
}

const site: ExportedHandler<Env> = {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname === '/authorize') {
      return request.method === 'POST'
        ? answerConsent(request, env)
        : askConsent(request, env)
    }
    if (url.pathname === '/api/urls' && request.method === 'POST')
      return makeUrl(request, env)
    if (url.pathname === '/api/urls/alive' && request.method === 'POST')
      return urlAlive(request, env)
    if (url.pathname === '/api/config')
      return Response.json(
        {
          url: env.MCP_URL,
          siteKey: env.TURNSTILE_SITE_KEY,
          limits: { ...limits, maxAgeDays: bounds(env).maxAgeDays },
        },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    return env.ASSETS.fetch(request)
  },
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // A personal URL carries its own sign-in, so it is served before OAuth.
    const pathname = new URL(request.url).pathname
    const secret = personalSecret(pathname)
    if (secret) {
      const signIn = await signInFor(env, secret)
      if (!signIn)
        return Response.json(
          { error: 'This URL has expired or never existed. Get a new one on the page.' },
          { status: 404 },
        )
      await used(env, signIn.owner)
      return createMcpHandler(() => createServer(env, signIn), {
        route: pathname,
      })(request, env, ctx)
    }
    return new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: mcp as never,
      defaultHandler: site,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/token',
      clientRegistrationEndpoint: '/register',
      // A token lasts as long as an unused sign-in; a client refreshes it
      // while its sign-in is kept, up to its maximum age.
      accessTokenTTL: limits.lifetimeMs / 1000,
      refreshTokenTTL: bounds(env).maxAgeMs / 1000,
      resourceMetadata: {
        resource: env.MCP_URL,
        resource_name: 'Hermitbox Linux',
      },
    }).fetch(request, env, ctx)
  },
} satisfies ExportedHandler<Env>
