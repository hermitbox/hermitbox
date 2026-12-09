// SPDX-License-Identifier: Apache-2.0
/**
 * The calls of Hermitbox's public API this demo makes, over `fetch`, each timed: make a sandbox,
 * read it, sleep, wake, stop, snapshot, make a sandbox from a snapshot, delete, and open its
 * terminal. The shapes are the SDK's types. It runs inside the Worker, where the key lives, and
 * never in a browser.
 *
 * It is not the SDK: the SDK opens a terminal with the `WebSocket` constructor, and a Worker opens
 * an outgoing socket with `fetch` and an `Upgrade` header instead.
 */

import type { MakeRequest, SandboxView, SnapshotView } from 'hermitbox'

export type { MakeRequest, SandboxView, SnapshotView }

/** The fields of the API's `SandboxToken` this file reads; the SDK doesn't export that type. */
type SandboxToken = { token: string; url: string }

/** `fetch` as this file calls it, so a test can pass its own. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

export class HermitboxFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** The API's `details`, as it sent them, or a refusal's numbers (`capacity.ts`). */
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'HermitboxFailure'
  }
}

export type Timed<T> = { value: T; ms: number }

/** A sleep's or a wake's answer: a sleep `suspended` (memory kept) or `stopped` (files kept), a
 * wake `resumed` with its memory or `booted` from its files. */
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

  #sandbox(id: string, verb = '') {
    return `/v1/sandboxes/${encodeURIComponent(id)}${verb ? `/${verb}` : ''}`
  }

  make(request: MakeRequest) {
    return this.#timed(() =>
      this.#call<SandboxView>('/v1/sandboxes', 'POST', request),
    )
  }

  /** The sandbox as it is, without waking it. */
  view(id: string) {
    return this.#call<SandboxView>(`${this.#sandbox(id)}?wake=false`)
  }

  sleep(id: string) {
    return this.#timed(() =>
      this.#call<Changed>(this.#sandbox(id, 'sleep'), 'POST'),
    )
  }

  wake(id: string) {
    return this.#timed(() =>
      this.#call<Changed>(this.#sandbox(id, 'wake'), 'POST'),
    )
  }

  stop(id: string) {
    return this.#timed(() =>
      this.#call<SandboxView>(this.#sandbox(id, 'stop'), 'POST'),
    )
  }

  snapshot(id: string) {
    return this.#timed(() =>
      this.#call<SnapshotView>(this.#sandbox(id, 'snapshots'), 'POST'),
    )
  }

  /** A new sandbox from a snapshot: a fork, or a rewind into a fresh sandbox. */
  fromSnapshot(snapshot: string, request: MakeRequest) {
    return this.#timed(() =>
      this.#call<SandboxView>(
        `/v1/snapshots/${encodeURIComponent(snapshot)}/sandboxes`,
        'POST',
        request,
      ),
    )
  }

  /** Deletes a sandbox and its snapshots; one already gone counts as deleted. */
  async delete(id: string) {
    try {
      await this.#call<{ existed: boolean }>(this.#sandbox(id), 'DELETE')
    } catch (error) {
      if (!(error instanceof HermitboxFailure) || error.code !== 'not_found')
        throw error
    }
  }

  /** Deletes one snapshot; one already gone counts as deleted. */
  async deleteSnapshot(id: string, snapshot: string) {
    try {
      await this.#call<{ existed: boolean }>(
        `${this.#sandbox(id, 'snapshots')}/${encodeURIComponent(snapshot)}`,
        'DELETE',
      )
    } catch (error) {
      if (!(error instanceof HermitboxFailure) || error.code !== 'not_found')
        throw error
    }
  }

  /** Opens the sandbox's terminal: a token from the public API, then a socket to the sandbox's
   * agent through the edge, carrying the token as a subprotocol, as the SDK does. */
  async terminal(id: string): Promise<WebSocket> {
    const token = await this.#call<SandboxToken>(
      this.#sandbox(id, 'token'),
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
        'The sandbox did not open its terminal',
      )
    ;(socket as WebSocket & { accept?: () => void }).accept?.()
    return socket
  }
}
