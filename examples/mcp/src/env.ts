/** The Worker's bindings (wrangler.toml), and the secret it is given. */
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider'
import type { Gate } from './gate.ts'
import type { Machine } from './machine.ts'

export interface Env {
  MACHINE: DurableObjectNamespace<Machine>
  GATE: DurableObjectNamespace<Gate>
  /** The OAuth library's grants, clients and tokens. */
  OAUTH_KV: KVNamespace
  /** Set by the OAuth library for the page that signs people in. */
  OAUTH_PROVIDER: OAuthHelpers
  ASSETS: Fetcher
  /** The MCP endpoint's address, which tokens are issued for. */
  MCP_URL: string
  /** Turnstile's site key, public. */
  TURNSTILE_SITE_KEY: string
  /** Turnstile's secret key (`wrangler secret put TURNSTILE_SECRET`). */
  TURNSTILE_SECRET: string
  /** The demo's bounds (`limits.ts`, `VARS`), set as secrets. */
  MCP_LIVE_MACHINES?: string
  MCP_MAX_AGE_DAYS?: string
  MCP_ADDRESS_MACHINES?: string
}
