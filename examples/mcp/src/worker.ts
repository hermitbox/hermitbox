/**
 * The Worker: one remote MCP URL (`/mcp`) behind OAuth. The OAuth library
 * serves discovery, client registration and tokens; `/authorize` is the
 * sign-in page (authorize.ts); `/mcp` builds the MCP server for the
 * sign-in a token carries (server.ts); everything else is the page that
 * says how to add the URL to an agent.
 */
import { OAuthProvider } from '@cloudflare/workers-oauth-provider'
import { createMcpHandler } from 'agents/mcp/server'
import { answerConsent, askConsent } from './authorize.ts'
import type { Env } from './env.ts'
import { limits } from './limits.ts'
import { createServer, type SignIn } from './server.ts'

export { Gate } from './gate.ts'
export { Machine } from './machine.ts'

const mcp: ExportedHandler<Env> = {
  fetch(request, env, ctx) {
    const signIn = (ctx as ExecutionContext<SignIn>).props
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
    if (url.pathname === '/api/config')
      return Response.json(
        { url: env.MCP_URL, limits },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    return env.ASSETS.fetch(request)
  },
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: mcp as never,
      defaultHandler: site,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/token',
      clientRegistrationEndpoint: '/register',
      accessTokenTTL: limits.lifetimeMs / 1000,
      refreshTokenTTL: limits.lifetimeMs / 1000,
      resourceMetadata: {
        resource: env.MCP_URL,
        resource_name: 'Hermitbox Linux',
      },
    }).fetch(request, env, ctx)
  },
} satisfies ExportedHandler<Env>
