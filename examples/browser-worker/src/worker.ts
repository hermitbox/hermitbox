// SPDX-License-Identifier: Apache-2.0
/** The browser Worker: Kitesurf's own Worker, unmodified, behind a small HTTP API for one page
 * at a time. `POST /` with `{"url"}` answers the page's text as JSON, and with
 * `{"url", "screenshot": true}` a PNG. Every request carries the shared secret in
 * `authorization: Bearer …`. It drives the engine in this same isolate over CDP; the engine's
 * own CDP endpoint and DevTools are never served, so the public URL is this API alone.
 * Not for keeping pages between requests: each request opens a target and closes it. */
import { StatusCodes } from 'http-status-codes'
// Kitesurf 2026.12.3's Worker build (vendor/kitesurf, through wrangler.jsonc's alias), fetched by
// scripts/fetch-kitesurf.sh and never edited.
import { KitesurfEngine } from 'kitesurf-engine'
import { type Engine, render } from './page.ts'
import { asked } from './request.ts'

// The engine reaches these through ctx.exports, so they keep their own names: each page runs in a
// Dynamic Worker (the LOADER binding) that they host, trace and keep off the network.
export {
  DeniedOutbound,
  PageIsolateHost,
  PageScriptTail,
  SandboxOutbound,
  SpanSink,
} from 'kitesurf-engine'

export interface Env {
  /** The shared secret the box Worker sends; without it every request is refused. */
  BROWSER_SECRET?: string
  /** How long one request may spend on its page, in milliseconds. */
  PAGE_TIMEOUT_MS?: string
  LOADER: unknown
  FONT_ASSETS: Fetcher
}

/** Used when PAGE_TIMEOUT_MS is unset or not a positive number. */
const DEFAULT_PAGE_TIMEOUT_MS = 15_000

const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
const refusal = (status: number, message: string) =>
  json(status, { error: { message } })

/** Compares the bearer token with the secret without leaking where they differ. */
function authorized(request: Request, secret: string | undefined) {
  if (!secret) return false
  const given = /^Bearer (.+)$/.exec(
    request.headers.get('authorization') ?? '',
  )?.[1]
  if (!given) return false
  const encoder = new TextEncoder()
  const a = encoder.encode(given)
  const b = encoder.encode(secret)
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b)
}

class Deadline extends Error {}

/** Kitesurf's engine entrypoint, answering this API on `/` and nothing else. */
export default class BrowserWorker extends KitesurfEngine<Env> {
  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== '/')
      return refusal(StatusCodes.NOT_FOUND, 'Not found')
    if (request.method !== 'POST')
      return refusal(StatusCodes.METHOD_NOT_ALLOWED, 'Use POST')
    if (!authorized(request, this.env.BROWSER_SECRET))
      return refusal(
        StatusCodes.UNAUTHORIZED,
        'A valid bearer secret is required',
      )
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return refusal(
        StatusCodes.BAD_REQUEST,
        'The body must be JSON: {"url", "screenshot"?}',
      )
    }
    const wanted = asked(body)
    if ('refused' in wanted)
      return refusal(
        wanted.invalid
          ? StatusCodes.BAD_REQUEST
          : StatusCodes.UNPROCESSABLE_ENTITY,
        wanted.refused,
      )
    const timeout = Number(this.env.PAGE_TIMEOUT_MS)
    const limit =
      Number.isFinite(timeout) && timeout > 0
        ? timeout
        : DEFAULT_PAGE_TIMEOUT_MS
    // The deadline cancels the page itself, so its target and connection close too.
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(new Deadline()), limit)
    const engine: Engine = (inner) => super.fetch(inner)
    const page = render(engine, wanted.url, wanted.screenshot, deadline.signal)
    // A page still closing after its answer finishes in the background.
    this.ctx.waitUntil(
      page.catch(() => undefined).finally(() => clearTimeout(timer)),
    )
    const stopped = new Promise<never>((_, reject) =>
      deadline.signal.addEventListener('abort', () =>
        reject(deadline.signal.reason),
      ),
    )
    try {
      const rendered = await Promise.race([page, stopped])
      if (rendered.kind === 'png')
        return new Response(rendered.png, {
          headers: { 'content-type': 'image/png', 'cache-control': 'no-store' },
        })
      return json(StatusCodes.OK, {
        url: wanted.url.href,
        title: rendered.title,
        text: rendered.text,
        truncated: rendered.truncated,
      })
    } catch (error) {
      if (error instanceof Deadline)
        return refusal(
          StatusCodes.GATEWAY_TIMEOUT,
          `The page took longer than ${limit} ms`,
        )
      return refusal(
        StatusCodes.BAD_GATEWAY,
        error instanceof Error ? error.message : 'The engine failed',
      )
    } finally {
      clearTimeout(timer)
    }
  }
}
