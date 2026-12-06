// SPDX-License-Identifier: Apache-2.0
/** One page, loaded and read over CDP: a connection to the engine's browser endpoint, a target
 * for the page, then its text or its PNG. An abort signal cancels whatever is waiting, and the
 * target and connection are closed however the page ends, deadline included. Not for the API,
 * its secret or its addresses (worker.ts, request.ts, address.ts). */

/** The engine's fetch handler, which opens its CDP WebSocket in the same isolate. */
export type Engine = (request: Request) => Promise<Response>

/** The page's text is cut here, so one answer stays bounded. */
export const TEXT_LIMIT = 1024 * 1024
/** How long closing a page may take before the connection is closed under it. */
export const CLOSE_MS = 2_000

export type Rendered =
  | { kind: 'text'; title: string; text: string; truncated: boolean }
  | { kind: 'png'; png: Uint8Array }

type Waiter = {
  resolve: (value: Record<string, unknown>) => void
  reject: (error: Error) => void
}

/** One CDP connection, answering each command by its id. cancel() rejects everything waiting,
 * while the socket stays open for the commands that clean up. */
export class Cdp {
  #socket: WebSocket
  #next = 1
  #pending = new Map<number, Waiter>()
  #events = new Map<string, Waiter>()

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
      } else if (message.method) {
        const waiting = this.#events.get(message.method)
        this.#events.delete(message.method)
        waiting?.resolve(message.params ?? {})
      }
    })
    const lost = () =>
      this.cancel(new Error('The engine closed the connection'))
    socket.addEventListener('close', lost)
    socket.addEventListener('error', lost)
  }

  /** Opens the engine's browser endpoint through its own fetch handler. */
  static async open(engine: Engine) {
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
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.#events.set(method, { resolve, reject })
    })
  }

  /** Rejects every command and event still waiting. */
  cancel(reason: Error) {
    for (const waiting of [...this.#pending.values(), ...this.#events.values()])
      waiting.reject(reason)
    this.#pending.clear()
    this.#events.clear()
  }

  close() {
    this.#socket.close()
  }
}

/** The reason a cancelled page stopped. */
function stopped(signal: AbortSignal) {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('The page was cancelled')
}

/** Loads one page and reads its text or its PNG. The signal cancels it at any await; the target
 * and the connection are closed whatever happens. */
export async function render(
  engine: Engine,
  url: URL,
  screenshot: boolean,
  signal: AbortSignal,
): Promise<Rendered> {
  if (signal.aborted) throw stopped(signal)
  const cdp = await Cdp.open(engine)
  const cancel = () => cdp.cancel(stopped(signal))
  signal.addEventListener('abort', cancel)
  try {
    if (signal.aborted) throw stopped(signal)
    const { targetId } = (await cdp.send('Target.createTarget', {
      url: 'about:blank',
    })) as { targetId: string }
    try {
      const { sessionId } = (await cdp.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      })) as { sessionId: string }
      await cdp.send('Page.enable', {}, sessionId)
      const loaded = cdp.once('Page.loadEventFired')
      // Settled even if nothing awaits it, when the navigation fails first.
      loaded.catch(() => undefined)
      const navigated = (await cdp.send(
        'Page.navigate',
        { url: url.href },
        sessionId,
      )) as {
        errorText?: string
      }
      if (navigated.errorText)
        throw new Error(`The page failed to load: ${navigated.errorText}`)
      await loaded
      if (screenshot) {
        const { data } = (await cdp.send(
          'Page.captureScreenshot',
          { format: 'png' },
          sessionId,
        )) as { data: string }
        return {
          kind: 'png',
          png: Uint8Array.from(atob(data), (char) => char.charCodeAt(0)),
        }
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
      return {
        kind: 'text',
        title,
        text: text.slice(0, TEXT_LIMIT),
        truncated: text.length > TEXT_LIMIT,
      }
    } finally {
      // Bounded, so a stalled engine can't hold the page past its deadline for long.
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        cdp.send('Target.closeTarget', { targetId }),
        new Promise((resolve) => {
          timer = setTimeout(resolve, CLOSE_MS)
        }),
      ]).catch(() => undefined)
      clearTimeout(timer)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cdp.close()
  }
}
