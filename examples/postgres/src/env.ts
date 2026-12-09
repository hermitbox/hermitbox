// SPDX-License-Identifier: AGPL-3.0-only
/** The Worker's bindings (wrangler.toml) and the secrets it is given. */
import type { Database } from './database.ts'
import type { Gate } from './gate.ts'

export interface Env {
  DATABASES: DurableObjectNamespace<Database>
  GATE: DurableObjectNamespace<Gate>
  ASSETS: Fetcher
  /** The Hermitbox host's API address, and a project key for it (a secret). */
  HERMITBOX_API_URL: string
  HERMITBOX_API_KEY: string
  /** The name `psql` reaches the host's edge by: an address record for the
   * host, outside any proxy, since the edge takes raw TCP. */
  POSTGRES_HOST: string
  /** Turnstile's site key, public, and its secret key (a secret). */
  TURNSTILE_SITE_KEY: string
  TURNSTILE_SECRET: string
  /** A key that stands in for Turnstile in the `x-postgres-check` header,
   * for the demo's own live checks; without it, every database needs
   * Turnstile. */
  POSTGRES_CHECK_KEY?: string
  /** The demo's bounds (`limits.ts`, `VARS`), set as secrets. */
  POSTGRES_LIVE?: string
  POSTGRES_ADDRESS?: string
  POSTGRES_AWAKE?: string
  POSTGRES_MAX_AGE_DAYS?: string
}
