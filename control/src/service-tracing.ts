// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Isolated request context, W3C propagation and optional OTLP export for a hermitbox service. */
import {
  defaultTextMapSetter,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { StatusCodes } from 'http-status-codes'

export function recordHttpResult(
  span: Span,
  method: string,
  route: string,
  status: number,
) {
  span.updateName(`${method} ${route}`)
  span.setAttributes({
    'http.request.method': method,
    'http.route': route,
    'http.response.status_code': status,
  })
  if (status >= StatusCodes.INTERNAL_SERVER_ERROR)
    span.setStatus({ code: SpanStatusCode.ERROR })
}

const propagation = new W3CTraceContextPropagator()
const headersGetter = {
  keys: (headers: Headers) => [...headers.keys()],
  get: (headers: Headers, key: string) => headers.get(key) ?? undefined,
}

export class ServiceTracing {
  readonly #active = new AsyncLocalStorageContextManager().enable()
  readonly #provider: TracerProvider
  readonly #tracer

  constructor(service: string, endpoint?: string) {
    this.#provider = new TracerProvider({
      resource: resourceFromAttributes({ 'service.name': service }),
      spanProcessors: endpoint
        ? [
            new BatchSpanProcessor({
              exporter: new OTLPTraceExporter({ url: endpoint }),
            }),
          ]
        : [],
    })
    this.#tracer = this.#provider.getTracer(service)
  }

  headers(): Record<string, string> {
    const headers: Record<string, string> = {}
    propagation.inject(this.#active.active(), headers, defaultTextMapSetter)
    return headers
  }

  get traceId(): string | undefined {
    return trace.getSpanContext(this.#active.active())?.traceId
  }

  async inbound<T>(
    request: Request,
    run: (span: Span) => Promise<T>,
  ): Promise<T> {
    const incoming = propagation.extract(
      ROOT_CONTEXT,
      request.headers,
      headersGetter,
    )
    const span = this.#tracer.startSpan(
      'hermitbox HTTP request',
      { kind: SpanKind.SERVER },
      incoming,
    )
    const current = trace.setSpan(incoming, span)
    return this.#active.with(current, async () => {
      try {
        return await run(span)
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR })
        throw error
      } finally {
        span.end()
      }
    })
  }

  async close() {
    this.#active.disable()
    await this.#provider.shutdown()
  }
}
