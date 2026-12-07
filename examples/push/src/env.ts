// SPDX-License-Identifier: AGPL-3.0-only
/** The Worker's bindings (wrangler.toml), its variables and its secrets. */
import type { Gate } from './gate.ts'
import type { Remote } from './remote.ts'

export interface Env {
  REMOTE: DurableObjectNamespace<Remote>
  GATE: DurableObjectNamespace<Gate>
  ARTIFACTS: Artifacts
  ASSETS: Fetcher
  /** Where Hermitbox's API answers, and a project key for it (a secret). */
  HERMITBOX_API_URL: string
  HERMITBOX_API_KEY: string
  /** The host pushes go to, such as `push.hermitbox.dev`; previews are
   * named under it. Without it, the host each request came to. */
  PUSH_HOST?: string
  /** The edge's domain the sandboxes' own addresses end in, which a Vite
   * app is told to answer; without it, the API's host. */
  PUSH_EDGE_DOMAIN?: string
  /** Turnstile's site key, public, and its secret. */
  TURNSTILE_SITE_KEY: string
  TURNSTILE_SECRET: string
  /** A key our own checks send to pass the person check without Turnstile,
   * in the `x-push-check` header. Unset, nothing passes that way. */
  PUSH_CHECK_KEY?: string
  /** The limits (`limits.ts`'s `VARS`) are read from here too. */
  [name: `PUSH_${string}`]: string | undefined
}
