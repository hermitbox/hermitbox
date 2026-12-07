// SPDX-License-Identifier: Apache-2.0
/** The Worker's bindings (wrangler.toml), and the secret it is given. */
import type { Database } from './database.ts'
import type { Gate } from './gate.ts'

export interface Env {
  DATABASE: DurableObjectNamespace<Database>
  GATE: DurableObjectNamespace<Gate>
  ASSETS: Fetcher
  /** Turnstile's site key, public. */
  TURNSTILE_SITE_KEY: string
  /** Turnstile's secret key (`wrangler secret put TURNSTILE_SECRET`). */
  TURNSTILE_SECRET: string
  /** Databases alive at once across every visitor, a secret set at deploy (`limits.ts`'s
   * `liveDatabases`). */
  POSTGRES_LIVE_DATABASES?: string
}
