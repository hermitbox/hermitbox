/** The Worker's bindings (wrangler.toml), and the secret it is given. */
import type { Box } from './box.ts'
import type { Gate } from './gate.ts'

export interface Env {
  BOX: DurableObjectNamespace<Box>
  GATE: DurableObjectNamespace<Gate>
  ASSETS: Fetcher
  /** Turnstile's site key, public. */
  TURNSTILE_SITE_KEY: string
  /** Turnstile's secret key (`wrangler secret put TURNSTILE_SECRET`). */
  TURNSTILE_SECRET: string
  /** The demo's bounds (`limits.ts`, `VARS`), set as secrets. */
  BOX_LIVE_MACHINES?: string
  BOX_MAX_AGE_DAYS?: string
  BOX_ADDRESS_MACHINES?: string
}
