/** The Worker's bindings (wrangler.toml), and the secrets it is given. */
import type { Browser } from './browser.ts'
import type { Gate } from './gate.ts'

export interface Env {
  BROWSERS: DurableObjectNamespace<Browser>
  GATE: DurableObjectNamespace<Gate>
  ASSETS: Fetcher
  /** The Hermitbox host's API (`wrangler.toml`). */
  HERMITBOX_API_URL: string
  /** Its project key (`wrangler secret put HERMITBOX_API_KEY`). */
  HERMITBOX_API_KEY: string
  /** Turnstile's site key, public. */
  TURNSTILE_SITE_KEY: string
  /** Turnstile's secret key (`wrangler secret put TURNSTILE_SECRET`). */
  TURNSTILE_SECRET: string
  /** The demo's bounds (`limits.ts`, `VARS`), set as secrets. */
  BROWSER_LIVE_BROWSERS?: string
  BROWSER_KEPT_BROWSERS?: string
  BROWSER_ADDRESS_BROWSERS?: string
  BROWSER_MAX_AGE_DAYS?: string
  BROWSER_UNITS?: string
}
