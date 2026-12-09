// SPDX-License-Identifier: AGPL-3.0-only
/** The Worker's bindings (wrangler.toml) and the secrets it is given. */
import type { Gate } from './gate.ts'
import type { AgentSession } from './session.ts'

export interface Env {
  AGENTS: DurableObjectNamespace<AgentSession>
  GATE: DurableObjectNamespace<Gate>
  AI: Ai
  ASSETS: Fetcher
  /** The Hermitbox host's API address, and a project key for it (a secret). */
  HERMITBOX_API_URL: string
  HERMITBOX_API_KEY: string
  /** Turnstile's site key, public, and its secret key (a secret). */
  TURNSTILE_SITE_KEY: string
  TURNSTILE_SECRET: string
  /** A key that stands in for Turnstile in the `x-agent-check` header, for
   * the demo's own live checks; without it, every agent needs Turnstile. */
  AGENT_CHECK_KEY?: string
  /** The demo's bounds (`limits.ts`, `VARS`), set as secrets. */
  AGENT_LIVE_AGENTS?: string
  AGENT_ADDRESS_AGENTS?: string
  AGENT_AWAKE?: string
  AGENT_MAX_AGE_DAYS?: string
}
