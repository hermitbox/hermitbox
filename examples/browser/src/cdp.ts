/**
 * One Chrome DevTools Protocol connection over a WebSocket: commands answered by id, events
 * passed to a handler, every command still waiting refused when the socket closes. The browser
 * answers CDP itself; this only numbers the messages.
 *
 * Not for: what the demo asks the browser (browser.ts), or how a visitor's input becomes a
 * command (input.ts).
 */

/** A CDP event: its method, its parameters, and the target session it came from. */
export type CdpEvent = {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

/** What a command's answer carries when the browser refuses it. */
export class CdpError extends Error {
  constructor(
    readonly method: string,
    message: string,
  ) {
    super(`${method}: ${message}`)
    this.name = 'CdpError'
  }
}

type Waiting = {
  method: string
  resolve: (value: Record<string, unknown>) => void
  reject: (error: Error) => void
}

export class Cdp {
  readonly #socket: WebSocket
  readonly #waiting = new Map<number, Waiting>()
  #next = 0
  #closed = false

  /** `onEvent` gets every event; `onClose` once, when the socket closes for any reason. */
  constructor(
    socket: WebSocket,
    onEvent: (event: CdpEvent) => void,
    onClose: () => void,
  ) {
    this.#socket = socket
    socket.addEventListener('message', (message) => {
      if (typeof message.data !== 'string') return
      const value = JSON.parse(message.data) as {
        id?: number
        result?: Record<string, unknown>
        error?: { message?: string }
      } & Partial<CdpEvent>
      if (value.id !== undefined) {
        const waiting = this.#waiting.get(value.id)
        if (!waiting) return
        this.#waiting.delete(value.id)
        if (value.error)
          waiting.reject(
            new CdpError(waiting.method, value.error.message ?? 'refused'),
          )
        else waiting.resolve(value.result ?? {})
      } else if (value.method)
        onEvent({
          method: value.method,
          params: value.params ?? {},
          sessionId: value.sessionId,
        })
    })
    const close = () => {
      if (this.#closed) return
      this.#closed = true
      for (const waiting of this.#waiting.values())
        waiting.reject(new CdpError(waiting.method, 'the browser went away'))
      this.#waiting.clear()
      onClose()
    }
    socket.addEventListener('close', close)
    socket.addEventListener('error', close)
  }

  get closed() {
    return this.#closed
  }

  /** Sends one command, to the browser or, with `sessionId`, to one tab, and waits for its answer. */
  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (this.#closed)
      return Promise.reject(new CdpError(method, 'the browser went away'))
    const id = ++this.#next
    return new Promise<T>((resolve, reject) => {
      this.#waiting.set(id, {
        method,
        resolve: resolve as (value: Record<string, unknown>) => void,
        reject,
      })
      this.#socket.send(JSON.stringify({ id, method, params, sessionId }))
    })
  }

  close() {
    try {
      this.#socket.close()
    } catch {
      // Already closed.
    }
  }
}
