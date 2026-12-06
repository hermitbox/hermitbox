/** The Worker's bindings (wrangler.toml), and the secret it is given. */
import type { LinuxAgent } from './agent.ts'
import type { Gate } from './gate.ts'

export interface Env {
  LinuxAgent: DurableObjectNamespace<LinuxAgent>
  GATE: DurableObjectNamespace<Gate>
  AI: Ai
  ASSETS: Fetcher
  /** Turnstile's site key, public. */
  TURNSTILE_SITE_KEY: string
  /** Turnstile's secret key (`wrangler secret put TURNSTILE_SECRET`). */
  TURNSTILE_SECRET: string
}
