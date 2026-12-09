// SPDX-License-Identifier: AGPL-3.0-only
/** The Worker's bindings (wrangler.toml), its variables and its secrets. */
import type { Gate } from './gate.ts'
import type { Visitor } from './visitor.ts'

export interface Env {
  VISITOR: DurableObjectNamespace<Visitor>
  GATE: DurableObjectNamespace<Gate>
  ASSETS: Fetcher
  /** The Hermitbox host's public API address, and its project key (a secret). */
  HERMITBOX_API_URL: string
  HERMITBOX_API_KEY: string
  /** The image every sandbox of the demo runs. */
  MCP_IMAGE: string
  /** Turnstile's site key, public, and its secret. */
  TURNSTILE_SITE_KEY: string
  TURNSTILE_SECRET: string
  /** A key our own checks send in `x-mcp-check` to pass the person check without Turnstile.
   * Unset, nothing passes that way. */
  MCP_CHECK_KEY?: string
  /** The limits (`limits.ts`'s `VARS`) are read from here too. */
  [name: `MCP_${string}`]: string | undefined
}
