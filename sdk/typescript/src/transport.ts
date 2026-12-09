// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/** Private authenticated HTTP transport and wire types. No endpoint convenience methods or mutation retries. */
import type { components } from './generated/api.ts'
import { tracedRequest } from './trace.ts'
export type Sandbox = components['schemas']['Sandbox']
export type SandboxBackend = components['schemas']['SandboxBackend']
export type SandboxEvent = components['schemas']['SandboxEvent']
export type SandboxWokenEvent = components['schemas']['SandboxWokenEvent']
export type SandboxWokenData = components['schemas']['SandboxWokenData']
export type SandboxMetrics = components['schemas']['SandboxMetrics']
export type SandboxMetricsSample = components['schemas']['SandboxMetricsSample']
export type SandboxMetricsHistory =
  components['schemas']['SandboxMetricsHistory']
export type MakeRequest = components['schemas']['MakeRequest']
export type ExecRequest = components['schemas']['ExecRequest']
export type ExecEvent = components['schemas']['ExecEvent']
export type Snapshot = components['schemas']['Snapshot']
export class HermitboxError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly traceId?: string,
  ) {
    super(message)
    this.name = 'HermitboxError'
  }
}
export class Transport {
  readonly baseUrl: string
  readonly fetch: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>
  constructor(
    readonly options: { url: string; key: string; fetch?: typeof fetch },
  ) {
    Object.defineProperty(this, 'options', { enumerable: false })
    this.baseUrl = options.url.replace(/\/$/, '')
    // Called through a function, never as this object's method: a Worker refuses `fetch`
    // called with any `this` but the global one ("Illegal invocation").
    this.fetch =
      options.fetch ??
      ((input: string | URL | Request, init?: RequestInit) =>
        globalThis.fetch(input, init))
  }
  async raw(
    path: string,
    method = 'GET',
    body?: unknown,
    key?: string,
    signal?: AbortSignal,
  ) {
    return this.send(path, method, {
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
    })
  }
  private send(path: string, method: string, options: RequestInit) {
    return tracedRequest(method, async (traceHeaders, traceId) => {
      const response = await this.fetch(`${this.baseUrl}${path}`, {
        ...options,
        method,
        redirect: 'manual',
        headers: {
          authorization: `Bearer ${this.options.key}`,
          ...options.headers,
          ...traceHeaders,
        },
      })
      if (!response.ok) {
        // Bun reads an empty body (a proxy's bare 502) as null.
        const data = ((await response.json().catch(() => null)) ?? {}) as {
          error?: { code?: string; message?: string; details?: unknown }
        }
        throw new HermitboxError(
          response.status,
          data.error?.code ?? 'http_error',
          data.error?.message ?? response.statusText,
          data.error?.details,
          traceId,
        )
      }
      return response
    })
  }
  async transfer(
    path: string,
    method = 'GET',
    body?: RequestInit['body'],
    signal?: AbortSignal,
  ) {
    return this.send(path, method, { body, signal })
  }
  async request<T>(
    path: string,
    method = 'GET',
    body?: unknown,
    key?: string,
  ): Promise<T> {
    return (await (await this.raw(path, method, body, key)).json()) as T
  }
}
export async function* ndjson<T>(
  response: Response,
  maxLine?: number,
): AsyncGenerator<T> {
  if (!response.body) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let rest = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      rest += decoder.decode(value, { stream: !done })
      let at = rest.indexOf('\n')
      while (at >= 0) {
        if (maxLine !== undefined && at > maxLine)
          throw new HermitboxError(
            0,
            'output_overflow',
            'Agent event exceeded its line budget',
          )
        const line = rest.slice(0, at)
        rest = rest.slice(at + 1)
        if (line.trim()) yield JSON.parse(line) as T
        at = rest.indexOf('\n')
      }
      if (maxLine !== undefined && rest.length > maxLine)
        throw new HermitboxError(
          0,
          'output_overflow',
          'Agent event exceeded its line budget',
        )
      if (done) break
    }
    if (rest.trim()) yield JSON.parse(rest) as T
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
