// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Control's operator-only Prometheus registry. HTTP labels come from the router, and pool
 * gauges read local pool state at scrape time without borrowing a database connection. */

import { METHODS } from 'node:http'
import { Counter, Gauge, Histogram, Registry } from '@prometheus-io/client'
import type { Context, MiddlewareHandler } from 'hono'
import { matchedRoutes } from 'hono/route'
import { METHOD_NAME_ALL } from 'hono/router'
import type { Pool } from 'pg'
import type { Db } from './database.ts'
import { FleetMetrics } from './fleet-metrics.ts'

export function httpRequestLabels(c: Context) {
  const route =
    matchedRoutes(c).findLast((match) => match.method !== METHOD_NAME_ALL)
      ?.path ?? 'unmatched'
  const method = METHODS.includes(c.req.method) ? c.req.method : 'OTHER'
  return { route, method }
}

export class ControlMetrics {
  readonly #registry = new Registry()
  readonly #requests = new Counter({
    name: 'hermitbox_control_http_requests_total',
    help: 'Control requests by registered route, HTTP method and response status.',
    labelNames: ['route', 'method', 'status'],
    registers: [this.#registry],
  })
  readonly #latency = new Histogram({
    name: 'hermitbox_control_http_request_duration_seconds',
    help: 'Seconds to produce a response, excluding subsequent streaming of its body.',
    labelNames: ['route', 'method'],
    registers: [this.#registry],
  })

  readonly fleet: FleetMetrics

  constructor(db: Db, pools: Readonly<Record<string, Pool>>) {
    this.fleet = new FleetMetrics(this.#registry, db)
    const gauges = [
      ['connections', 'Open PostgreSQL connections', 'totalCount'],
      ['idle', 'Idle PostgreSQL connections', 'idleCount'],
      [
        'waiting',
        'Requests waiting to borrow a PostgreSQL connection',
        'waitingCount',
      ],
    ] as const
    for (const [name, help, property] of gauges) {
      new Gauge({
        name: `hermitbox_control_db_pool_${name}`,
        help,
        labelNames: ['pool'],
        registers: [this.#registry],
        collect() {
          for (const [pool, instance] of Object.entries(pools))
            this.set({ pool }, instance[property])
        },
      })
    }
  }

  observe: MiddlewareHandler = async (c, next) => {
    const end = this.#latency.startTimer()
    await next()
    const { route, method } = httpRequestLabels(c)
    end({ route, method })
    this.#requests.inc({ route, method, status: String(c.res.status) })
  }

  async scrape() {
    await this.fleet.collect()
    return new Response(await this.#registry.metrics(), {
      headers: {
        'content-type': this.#registry.contentType,
        'cache-control': 'no-store',
      },
    })
  }
}
