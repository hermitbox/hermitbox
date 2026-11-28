// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Correlate a Hono request with the registered route and its completed response. */
import type { MiddlewareHandler } from 'hono'
import { httpRequestLabels } from './control-metrics.ts'
import { recordHttpResult, ServiceTracing } from './service-tracing.ts'

export class RequestTracing extends ServiceTracing {
  constructor(endpoint?: string) {
    super('hermitbox-control', endpoint)
  }

  serve: MiddlewareHandler = async (c, next) => {
    await this.inbound(c.req.raw, async (span) => {
      try {
        await next()
        const { method, route } = httpRequestLabels(c)
        recordHttpResult(span, method, route, c.res.status)
      } finally {
        const parent = this.headers().traceparent
        if (parent) c.header('traceparent', parent)
      }
    })
  }
}
