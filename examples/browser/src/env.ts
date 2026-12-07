/** The Worker's bindings (wrangler.toml), and the secrets it is given. */
import type { Browser } from './browser.ts'
import type { Gate } from './gate.ts'

export interface Env {
  BROWSERS: DurableObjectNamespace<Browser>
  GATE: DurableObjectNamespace<Gate>
  ASSETS: Fetcher
  /** The engine Worker (examples/browser-worker), by service binding. */
  ENGINE?: Fetcher
  /** The engine's shared secret (`wrangler secret put BROWSER_SECRET`). */
  BROWSER_SECRET?: string
  /** Turnstile's site key, public. */
  TURNSTILE_SITE_KEY: string
  /** Turnstile's secret key (`wrangler secret put TURNSTILE_SECRET`). */
  TURNSTILE_SECRET: string
  /** The demo's bounds (`limits.ts`, `VARS`), set as secrets. */
  BROWSER_LIVE_BROWSERS?: string
  BROWSER_MAX_AGE_DAYS?: string
  BROWSER_ADDRESS_BROWSERS?: string
  BROWSER_PAGES_PER_DAY?: string
}
