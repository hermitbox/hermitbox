/**
 * The calls of Hermitbox's public API the demo makes, over `fetch`: make a sandbox from the
 * browser template, read it, sleep, wake, stop, start and delete it, and open its browser's
 * DevTools socket. The shapes are the SDK's types. It runs in the Worker and its Durable Objects,
 * where the key lives, never in a visitor's page.
 *
 * It is not the SDK: a Worker opens an outgoing WebSocket with `fetch` and an `Upgrade` header,
 * where the SDK uses the `WebSocket` constructor.
 */
import type { components } from '../../../sdk/typescript/src/generated/api.ts'

/** A sandbox as the public API shows it. */
export type SandboxView = components['schemas']['Sandbox']

/** `fetch` as this file calls it, so a test can pass its own. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

export class HermitboxFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'HermitboxFailure'
  }
}

/** What a lifecycle verb answers: the sandbox, and for a wake its `tier`, `resumed` with its
 * memory or `booted` from its files; for a sleep, `suspended` or `stopped`. */
/** A DevTools socket address, and when it stops opening sockets (Unix seconds, as the agent
 * gives it). */
export type DevtoolsUrl = { url: string; expiresAt: number }

export type Woken = { sandbox: SandboxView; tier?: string }

/** The fields of the API's `SandboxToken` this file reads. */
type SandboxToken = { token: string; url: string }

/** The fields of the agent's browser access this file reads: an expiring CDP URL. */
type BrowserAccess = { url: string; expiresAt: number }

export class HermitboxApi {
  readonly #url: string
  readonly #key: string
  readonly #fetch: Fetch

  constructor(options: { url: string; key: string; fetch?: Fetch }) {
    this.#url = options.url.replace(/\/$/, '')
    this.#key = options.key
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init))
  }

  async #read<T>(response: Response): Promise<T> {
    if (!response.ok) {
      const failure = ((await response.json().catch(() => null)) ?? {}) as {
        error?: { code?: string; message?: string }
      }
      throw new HermitboxFailure(
        response.status,
        failure.error?.code ?? 'hermitbox_error',
        failure.error?.message ?? response.statusText,
      )
    }
    return (await response.json()) as T
  }

  #call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    return this.#fetch(`${this.#url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.#key}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then((response) => this.#read<T>(response))
  }

  #sandbox(id: string, verb = '') {
    return `/v1/sandboxes/${encodeURIComponent(id)}${verb ? `/${verb}` : ''}`
  }

  /** Makes a sandbox from `template`, running, with `units` of the host's units. */
  make(request: {
    template: string
    units: number
    ttl: number
    require: 'memory-sleep'[]
    labels: Record<string, string>
  }) {
    return this.#call<SandboxView>('/v1/sandboxes', 'POST', request)
  }

  /** The sandbox as it is now (reading it doesn't wake it); null once it is gone. */
  async get(id: string): Promise<SandboxView | null> {
    try {
      return await this.#call<SandboxView>(this.#sandbox(id))
    } catch (error) {
      if (error instanceof HermitboxFailure && error.status === 404) return null
      throw error
    }
  }

  sleep(id: string) {
    return this.#call<Woken>(this.#sandbox(id, 'sleep'), 'POST')
  }

  wake(id: string) {
    return this.#call<Woken>(this.#sandbox(id, 'wake'), 'POST')
  }

  /** Ends its processes and frees its memory; its files stay on the host. */
  stop(id: string) {
    return this.#call<Woken>(this.#sandbox(id, 'stop'), 'POST')
  }

  start(id: string) {
    return this.#call<Woken>(this.#sandbox(id, 'start'), 'POST')
  }

  async delete(id: string) {
    try {
      await this.#call(this.#sandbox(id), 'DELETE')
    } catch (error) {
      if (!(error instanceof HermitboxFailure && error.status === 404))
        throw error
    }
  }

  /** The DevTools socket address of the sandbox's browser: an agent token from the public API,
   * the browser's expiring access from the agent, then its discovery answer, all through the
   * host's edge. It opens sockets until `expiresAt`, and only while the same Chromium runs. */
  async devtoolsUrl(id: string): Promise<DevtoolsUrl> {
    const token = await this.#call<SandboxToken>(
      this.#sandbox(id, 'token'),
      'POST',
    )
    const access = await this.#read<BrowserAccess>(
      await this.#fetch(`${token.url.replace(/\/$/, '')}/_hermitbox/browser`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token.token}` },
      }),
    )
    const discovery = new URL(access.url)
    discovery.pathname = `${discovery.pathname.replace(/\/$/, '')}/json/version`
    const version = await this.#read<{ webSocketDebuggerUrl: string }>(
      await this.#fetch(discovery.href),
    )
    return { url: version.webSocketDebuggerUrl, expiresAt: access.expiresAt }
  }

  /** Opens a DevTools socket at `url`; it stays open past the address's expiry. */
  async devtools(url: string): Promise<WebSocket> {
    const socketUrl = new URL(url)
    socketUrl.protocol = socketUrl.protocol === 'wss:' ? 'https:' : 'http:'
    const response = await this.#fetch(socketUrl.href, {
      headers: { upgrade: 'websocket' },
    })
    const socket = (response as Response & { webSocket?: WebSocket | null })
      .webSocket
    if (!socket)
      throw new HermitboxFailure(
        response.status,
        'devtools_refused',
        'The browser did not open its DevTools socket',
      )
    ;(socket as WebSocket & { accept?: () => void }).accept?.()
    return socket
  }
}
