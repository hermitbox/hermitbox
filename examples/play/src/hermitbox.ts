// SPDX-License-Identifier: Apache-2.0
/**
 * The few calls of Hermitbox's public API the playground makes, over `fetch`, each timed: make a
 * sandbox, sleep, wake, snapshot, fork, delete, and open its terminal. The shapes are the SDK's
 * types. It runs inside the Worker, where the key lives, and never in a browser.
 *
 * It is not the SDK: the SDK opens a terminal with the `WebSocket` constructor, and a Worker opens
 * an outgoing socket with `fetch` and an `Upgrade` header instead.
 */

import type {
  ExecEvent,
  MakeRequest,
  SandboxMetricsSample,
  SandboxView,
  SnapshotView,
} from 'hermitbox'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import { entrypoint, environment } from './command.ts'

export type { MakeRequest, SandboxView, SnapshotView }

/** The image a playground sandbox runs: small, with a shell, and admitted by the server preset's
 * default image allowlist (`alpine:`), the image Hermitbox's own docs run. */
export const DEFAULT_IMAGE = 'alpine:3.22'

/** The image part of a make request. A sandbox made from an image keeps that image's own
 * command, which for a shell image exits at once; this gives it `command.ts`'s entrypoint,
 * which writes the `hermitbox` functions and then runs the SDK's keep-alive, and the `ENV`
 * that has the terminal's shell read them. */
export function imageRequest(image: string | undefined) {
  return {
    image: image || DEFAULT_IMAGE,
    entrypoint: entrypoint(),
    env: environment(),
  }
}

/** The fields of the API's `SandboxToken` this file reads; the SDK doesn't export that type. */
type SandboxToken = { token: string; url: string }

/** `fetch` as this file calls it, so a test can pass its own. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

export type ExecOutcome = {
  stdout: string
  stderr: string
  code: number | null
  timedOut: boolean
  truncated: boolean
}

/** The most of each stream a run keeps: the API's own capture of a command's output. A command
 * that prints without end (`yes`) would otherwise fill the Worker's memory before it timed out. */
export const OUTPUT_LIMIT = SDK_DEFAULTS.captureBytes

/** Takes `exec`'s NDJSON events (the API's `ExecEvent`) one line at a time into what the command
 * printed, at most `limit` characters of each stream, and how it ended. Output past the limit is
 * dropped and marked truncated. An `error` event is thrown. */
function collector(limit: number) {
  const outcome: ExecOutcome = {
    stdout: '',
    stderr: '',
    code: null,
    timedOut: false,
    truncated: false,
  }
  const take = (line: string) => {
    if (!line.trim()) return
    const event = JSON.parse(line) as ExecEvent
    if (event.type === 'stdout' || event.type === 'stderr') {
      const room = Math.max(0, limit - outcome[event.type].length)
      outcome[event.type] += event.data.slice(0, room)
      outcome.truncated ||= event.truncated || event.data.length > room
    } else if (event.type === 'exit') {
      outcome.code = event.code
      outcome.timedOut = event.timedOut
    } else if (event.type === 'error')
      throw new HermitboxFailure(0, event.error.code, event.error.message)
  }
  return { outcome, take }
}

/** Reads `exec`'s NDJSON events, all in `text`, into an outcome (`collector`). */
export function readExec(text: string, limit = OUTPUT_LIMIT): ExecOutcome {
  const { outcome, take } = collector(limit)
  for (const line of text.split('\n')) take(line)
  return outcome
}

/** Reads `exec`'s NDJSON events as they arrive (`collector`): only the output kept and the line
 * being read are held, and the rest of the stream is read through to its exit. */
export async function readExecStream(
  body: ReadableStream<Uint8Array> | null,
  limit = OUTPUT_LIMIT,
): Promise<ExecOutcome> {
  const { outcome, take } = collector(limit)
  if (!body) return outcome
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    pending += decoder.decode(value, { stream: true })
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) take(line)
  }
  take(pending + decoder.decode())
  return outcome
}

export class HermitboxFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** The API's `details`, as it sent them: which field, and what is wrong with it. */
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'HermitboxFailure'
  }
}

export type Timed<T> = { value: T; ms: number }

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

  make(request: MakeRequest) {
    return this.#timed(() =>
      this.#call<SandboxView>('/v1/sandboxes', 'POST', request),
    )
  }

  /** Sleep or wake, and the `tier` the answer reports: a sleep `suspended` (memory kept) or
   * `stopped` (files kept), a wake `resumed` with its memory or `booted` from its files. */
  #verb(id: string, verb: 'sleep' | 'wake') {
    return this.#timed(() =>
      this.#call<{ sandbox: SandboxView; tier?: string }>(
        `/v1/sandboxes/${encodeURIComponent(id)}/${verb}`,
        'POST',
      ),
    )
  }

  sleep(id: string) {
    return this.#verb(id, 'sleep')
  }

  wake(id: string) {
    return this.#verb(id, 'wake')
  }

  snapshot(id: string) {
    return this.#timed(() =>
      this.#call<SnapshotView>(
        `/v1/sandboxes/${encodeURIComponent(id)}/snapshots`,
        'POST',
      ),
    )
  }

  fork(snapshot: string, request: MakeRequest) {
    return this.#timed(() =>
      this.#call<SandboxView>(
        `/v1/snapshots/${encodeURIComponent(snapshot)}/sandboxes`,
        'POST',
        request,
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

  deleteSnapshot(id: string, snapshot: string) {
    return this.#call<{ existed: boolean }>(
      `/v1/sandboxes/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(snapshot)}`,
      'DELETE',
    )
  }

  /** Runs a command to its end and collects what it printed, as the API's `exec` streams it:
   * one JSON event per line. A sandbox just made can answer `not_running` for a moment, so that
   * answer is retried until `readyMs` has passed. */
  async exec(
    id: string,
    command: string[],
    timeoutS: number,
    readyMs = 10_000,
  ): Promise<Timed<ExecOutcome>> {
    const started = Date.now()
    for (;;) {
      const response = await this.#fetch(
        `${this.#url}/v1/sandboxes/${encodeURIComponent(id)}/exec`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.#key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ command, timeout: timeoutS }),
        },
      )
      if (response.ok) {
        const value = await readExecStream(response.body)
        return { value, ms: Date.now() - started }
      }
      const failure = ((await response.json().catch(() => null)) ?? {}) as {
        error?: { code?: string; message?: string }
      }
      const code = failure.error?.code ?? 'hermitbox_error'
      if (code !== 'not_running' || Date.now() - started > readyMs)
        throw new HermitboxFailure(
          response.status,
          code,
          failure.error?.message ?? response.statusText,
        )
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  /** The sandbox's snapshots, as the API lists them: id, size and when. */
  snapshots(id: string) {
    return this.#timed(
      async () =>
        (
          await this.#call<{ snapshots: SnapshotView[] }>(
            `/v1/sandboxes/${encodeURIComponent(id)}/snapshots`,
          )
        ).snapshots,
    )
  }

  /** The sandbox's latest usage sample: CPU, memory and processes against its limits, or a
   * sample whose `metrics` is null when none has been taken yet. */
  metrics(id: string) {
    return this.#timed(() =>
      this.#call<SandboxMetricsSample>(
        `/v1/sandboxes/${encodeURIComponent(id)}/metrics`,
      ),
    )
  }

  /** Opens the sandbox's terminal: a token from the public API, then a socket to the sandbox's
   * agent through the edge, carrying the token as a subprotocol, as the SDK does. */
  async terminal(id: string): Promise<WebSocket> {
    const token = await this.#call<SandboxToken>(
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
        'The sandbox did not open its terminal',
      )
    ;(socket as WebSocket & { accept?: () => void }).accept?.()
    return socket
  }
}
