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
import { pageAddress } from './address.ts'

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

/** The page's text is cut here, so one answer stays bounded. */
const TEXT_LIMIT = 1024 * 1024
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

/** One CDP connection to the engine in this isolate, answering each command by its id. */
class Cdp {
  #socket: WebSocket
  #next = 1
  #pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void
      reject: (error: Error) => void
    }
  >()
  #events = new Map<string, (params: Record<string, unknown>) => void>()

  private constructor(socket: WebSocket) {
    this.#socket = socket
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number
        method?: string
        params?: Record<string, unknown>
        result?: Record<string, unknown>
        error?: { message?: string }
      }
      if (message.id !== undefined) {
        const waiting = this.#pending.get(message.id)
        this.#pending.delete(message.id)
        if (message.error)
          waiting?.reject(new Error(message.error.message ?? 'CDP error'))
        else waiting?.resolve(message.result ?? {})
      } else if (message.method)
        this.#events.get(message.method)?.(message.params ?? {})
    })
    const fail = () => {
      for (const waiting of this.#pending.values())
        waiting.reject(new Error('The engine closed the connection'))
      this.#pending.clear()
    }
    socket.addEventListener('close', fail)
    socket.addEventListener('error', fail)
  }

  /** Opens the engine's browser endpoint through its own fetch handler, in this isolate. */
  static async open(engine: (request: Request) => Promise<Response>) {
    const upgrade = new Request('http://engine/devtools/browser', {
      headers: { upgrade: 'websocket' },
    })
    const response = await engine(upgrade)
    const socket = response.webSocket
    if (!socket) throw new Error('The engine did not open a CDP connection')
    socket.accept()
    return new Cdp(socket)
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ) {
    const id = this.#next++
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      this.#socket.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(sessionId ? { sessionId } : {}),
        }),
      )
    })
  }

  once(method: string) {
    return new Promise<Record<string, unknown>>((resolve) => {
      this.#events.set(method, (params) => {
        this.#events.delete(method)
        resolve(params)
      })
    })
  }

  close() {
    this.#socket.close()
  }
}

/** Loads one page and answers its text or its PNG; the target is closed whatever happens. */
async function render(
  engine: (request: Request) => Promise<Response>,
  url: URL,
  screenshot: boolean,
) {
  const cdp = await Cdp.open(engine)
  try {
    const { targetId } = (await cdp.send('Target.createTarget', {
      url: 'about:blank',
    })) as { targetId: string }
    try {
      const { sessionId } = (await cdp.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      })) as {
        sessionId: string
      }
      await cdp.send('Page.enable', {}, sessionId)
      const loaded = cdp.once('Page.loadEventFired')
      const navigated = (await cdp.send(
        'Page.navigate',
        { url: url.href },
        sessionId,
      )) as { errorText?: string }
      if (navigated.errorText)
        throw new Error(`The page failed to load: ${navigated.errorText}`)
      await loaded
      if (screenshot) {
        const { data } = (await cdp.send(
          'Page.captureScreenshot',
          { format: 'png' },
          sessionId,
        )) as { data: string }
        const png = Uint8Array.from(atob(data), (char) => char.charCodeAt(0))
        return new Response(png, {
          headers: { 'content-type': 'image/png', 'cache-control': 'no-store' },
        })
      }
      const evaluated = (await cdp.send(
        'Runtime.evaluate',
        {
          expression:
            'JSON.stringify([document.title, document.body ? document.body.innerText : ""])',
          returnByValue: true,
        },
        sessionId,
      )) as { result?: { value?: string } }
      const [title, text] = JSON.parse(
        evaluated.result?.value ?? '["",""]',
      ) as [string, string]
      return json(StatusCodes.OK, {
        url: url.href,
        title,
        text: text.slice(0, TEXT_LIMIT),
        truncated: text.length > TEXT_LIMIT,
      })
    } finally {
      await cdp.send('Target.closeTarget', { targetId }).catch(() => undefined)
    }
  } finally {
    cdp.close()
  }
}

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
    let body: { url?: unknown; screenshot?: unknown }
    try {
      body = (await request.json()) as typeof body
    } catch {
      return refusal(
        StatusCodes.BAD_REQUEST,
        'The body must be JSON: {"url", "screenshot"?}',
      )
    }
    if (body.screenshot !== undefined && typeof body.screenshot !== 'boolean')
      return refusal(
        StatusCodes.BAD_REQUEST,
        'screenshot must be true or false',
      )
    const verdict = pageAddress(body.url)
    if ('refused' in verdict)
      return refusal(StatusCodes.UNPROCESSABLE_ENTITY, verdict.refused)
    const timeout = Number(this.env.PAGE_TIMEOUT_MS)
    const limit =
      Number.isFinite(timeout) && timeout > 0
        ? timeout
        : DEFAULT_PAGE_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Deadline()), limit)
    })
    try {
      const engine = (inner: Request) => super.fetch(inner)
      return await Promise.race([
        render(engine, verdict.url, body.screenshot === true),
        deadline,
      ])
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
