// SPDX-License-Identifier: Apache-2.0
/** The parts of Kitesurf's Worker build (`vendor/kitesurf/index.js`) this Worker uses. The build
 * has no type declarations, so these are written from its exports; wrangler.jsonc's alias points
 * `kitesurf-engine` at the build and tsconfig.json's paths point it here. */
declare module 'kitesurf-engine' {
  import { WorkerEntrypoint } from 'cloudflare:workers'
  /** The engine: its fetch answers CDP discovery and the browser WebSocket. */
  export class KitesurfEngine<Env = unknown> extends WorkerEntrypoint<Env> {
    fetch(request: Request): Promise<Response>
  }
  /** Entrypoints the engine reaches through ctx.exports for its page isolates. */
  export const DeniedOutbound: unknown
  export const PageIsolateHost: unknown
  export const PageScriptTail: unknown
  export const SandboxOutbound: unknown
  export const SpanSink: unknown
  export default KitesurfEngine
}
