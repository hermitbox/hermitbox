// SPDX-License-Identifier: Apache-2.0
/**
 * The calls of Hermitbox's public API the box demo makes, from the Worker, where the key lives:
 * make a computer, read it, sleep and wake it (with the `tier` each answer reports, which the SDK's
 * handle doesn't keep), delete it, and open its terminal. Serving a port goes through the SDK
 * (`serve.ts`).
 *
 * Not the SDK's terminal: the SDK opens a socket with the `WebSocket` constructor, and a Worker
 * opens an outgoing socket with `fetch` and an `Upgrade` header instead.
 */

import type { MakeRequest, SandboxView } from 'hermitbox'

export type { MakeRequest, SandboxView }

/** `fetch` as this file calls it, so a test can pass its own. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

export class HermitboxFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** The API's `details`, as it sent them. */
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'HermitboxFailure'
  }
}

export type Timed<T> = { value: T; ms: number }

/** A sleep's answer: `suspended` (memory kept) or `stopped` (files kept); a wake's: `resumed`,
 * `booted` from its files or `restored` from an archive. */
export type Changed = { sandbox: SandboxView; tier?: string }

export class HermitboxApi {
  readonly #url: string
  readonly #key: string
  readonly #fetch: Fetch
  constructor(options: { url: string; key: string; fetch?: Fetch }) {
    this.#url = options.url.replace(/\/$/, '')
    this.#key = options.key
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init))
  }

  get url() {
    return this.#url
  }

  async #call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await this.#fetch(`${this.#url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.#key}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'POST'
          ? { 'idempotency-key': crypto.randomUUID() }
          : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) {
      const failure = ((await response.json().catch(() => null)) ?? {}) as {
        error?: { code?: string; message?: string; details?: unknown }
      }
      throw new HermitboxFailure(
        response.status,
        failure.error?.code ?? 'hermitbox_error',
        failure.error?.message ?? response.statusText,
        failure.error?.details,
      )
    }
    return (await response.json()) as T
  }

  async #timed<T>(work: () => Promise<T>): Promise<Timed<T>> {
    const started = Date.now()
    const value = await work()
    return { value, ms: Date.now() - started }
  }

  make(request: MakeRequest) {
    return this.#timed(() =>
      this.#call<SandboxView>('/v1/sandboxes', 'POST', request),
    )
  }

  view(id: string) {
    return this.#call<SandboxView>(`/v1/sandboxes/${encodeURIComponent(id)}`)
  }

  sleep(id: string) {
    return this.#timed(() =>
      this.#call<Changed>(
        `/v1/sandboxes/${encodeURIComponent(id)}/sleep`,
        'POST',
      ),
    )
  }

  wake(id: string) {
    return this.#timed(() =>
      this.#call<Changed>(
        `/v1/sandboxes/${encodeURIComponent(id)}/wake`,
        'POST',
      ),
    )
  }

  delete(id: string) {
    return this.#timed(() =>
      this.#call<{ existed: boolean }>(
        `/v1/sandboxes/${encodeURIComponent(id)}`,
        'DELETE',
      ),
    )
  }

  /** Opens the computer's terminal: a token from the public API, then a socket to the sandbox's
   * agent through the edge, carrying the token as a subprotocol, as the SDK does. */
  async terminal(id: string): Promise<WebSocket> {
    const token = await this.#call<{ token: string; url: string }>(
      `/v1/sandboxes/${encodeURIComponent(id)}/token`,
      'POST',
    )
    const response = await this.#fetch(
      `${token.url.replace(/\/$/, '')}/_hermitbox/terminal`,
      {
        headers: {
          upgrade: 'websocket',
          'sec-websocket-protocol': `hermitbox, hermitbox-token.${token.token}`,
        },
      },
    )
    const socket = (response as Response & { webSocket?: WebSocket | null })
      .webSocket
    if (!socket)
      throw new HermitboxFailure(
        response.status,
        'terminal_refused',
        'The computer did not open its terminal',
      )
    ;(socket as WebSocket & { accept?: () => void }).accept?.()
    return socket
  }
}
