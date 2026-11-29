// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/** W3C client spans join an application's active OpenTelemetry trace. A standalone client
 * can still report its trace ID when no provider or collector has been installed. */
import {
  context,
  defaultTextMapSetter,
  isSpanContextValid,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api'
import {
  parseTraceParent,
  W3CTraceContextPropagator,
} from '@opentelemetry/core'
import { TracerProvider } from '@opentelemetry/sdk-trace'

const standalone = new TracerProvider().getTracer('hermitbox.sdk')
const propagation = new W3CTraceContextPropagator()

export function requestTraceId(
  headers: HeadersInit | undefined,
): string | undefined {
  const parent = new Headers(headers).get('traceparent')
  return parent ? parseTraceParent(parent)?.traceId : undefined
}

export async function tracedRequest<T>(
  method: string,
  send: (headers: Record<string, string>, traceId: string) => Promise<T>,
): Promise<T> {
  const parent = context.active()
  const name = 'hermitbox request'
  const options = {
    kind: SpanKind.CLIENT,
    attributes: { 'http.request.method': method },
  }
  let span = trace.getTracer('hermitbox.sdk').startSpan(name, options, parent)
  if (
    !isSpanContextValid(span.spanContext()) ||
    span.spanContext().spanId === trace.getSpanContext(parent)?.spanId
  ) {
    span.end()
    span = standalone.startSpan(name, options, parent)
  }
  const headers: Record<string, string> = {}
  const current = trace.setSpan(parent, span)
  propagation.inject(current, headers, defaultTextMapSetter)
  try {
    return await context.with(current, () =>
      send(headers, span.spanContext().traceId),
    )
  } catch (error) {
    if (
      error instanceof Error &&
      !('traceId' in error) &&
      Object.isExtensible(error)
    )
      Object.defineProperty(error, 'traceId', {
        value: span.spanContext().traceId,
      })
    span.setStatus({ code: SpanStatusCode.ERROR })
    throw error
  } finally {
    span.end()
  }
}
