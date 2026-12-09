// SPDX-License-Identifier: AGPL-3.0-only
/** The Worker's bindings (wrangler.toml), its variables and its secrets. */
import type { Visitor, VisitorEnv } from './visitor.ts'

/** The Hermitbox API's address and key, the image, the Gate and the limits come from
 * `VisitorEnv`. */
export interface Env extends VisitorEnv {
  VISITOR: DurableObjectNamespace<Visitor>
  ASSETS: Fetcher
  /** Turnstile's site key, public, and its secret. */
  TURNSTILE_SITE_KEY: string
  TURNSTILE_SECRET: string
  /** A key our own checks send in `x-mcp-check` to pass the person check without Turnstile.
   * Unset, nothing passes that way. */
  MCP_CHECK_KEY?: string
}
