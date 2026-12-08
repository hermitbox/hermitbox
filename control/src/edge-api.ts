// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Edge-only authenticated routes mounted beside the public API on the private control listener. */
import { timingSafeEqual } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { Hono } from 'hono'
import { StatusCodes } from 'http-status-codes'
import { z } from 'zod'
import {
  EDGE_FEATURES_HEADER,
  EDGE_ID_HEADER,
  ROUTES_HELD_HEADER,
  ROUTES_VERSION_HEADER,
  ROUTES_WAIT_HEADER,
} from './edge-headers.ts'
import { ROUTES_GATHER_MS, ROUTES_WAIT_MS, sawEdge } from './edge-routed.ts'
import {
  IdleHint,
  SessionEvent,
  VisitReports,
  WakeRequest,
} from './edge-schemas.ts'
import type { EdgeService } from './edge-service.ts'
import { event } from './sql.ts'
export function edgeApi(service: EdgeService, token?: string) {
  const app = new Hono<{ Variables: { edge: string } }>()
  app.use('*', async (c, next) => {
    const expected = Buffer.from(`Bearer ${token ?? ''}`),
      given = Buffer.from(c.req.header('authorization') ?? '')
    if (
      !token ||
      expected.length !== given.length ||
      !timingSafeEqual(expected, given)
    )
      return c.json(
        { error: { code: 'unauthorized', message: 'Edge token required' } },
        StatusCodes.UNAUTHORIZED,
      )
    const id = c.req.header(EDGE_ID_HEADER)
    if (!id || id.length > 128)
      return c.json(
        {
          error: {
            code: 'invalid_request',
            message: 'x-edge-id is required (at most 128 characters)',
          },
        },
        StatusCodes.UNPROCESSABLE_ENTITY,
      )
    c.set('edge', id)
    await next()
  })
  app.onError((error, c) =>
    c.json(
      {
        error: {
          code: error instanceof z.ZodError ? 'invalid_request' : 'unavailable',
          message: 'Edge request refused',
        },
      },
      error instanceof z.ZodError
        ? StatusCodes.UNPROCESSABLE_ENTITY
        : StatusCodes.SERVICE_UNAVAILABLE,
    ),
  )
  app.get('/routes', async (c) => {
    const held = c.req.header(ROUTES_HELD_HEADER),
      version = held === undefined ? null : Number(held)
    if (version !== null && (!Number.isSafeInteger(version) || version < 0))
      return c.json(
        {
          error: { code: 'invalid_request', message: 'Invalid route version' },
        },
        StatusCodes.UNPROCESSABLE_ENTITY,
      )
    const features = (c.req.header(EDGE_FEATURES_HEADER) ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
    await sawEdge(service.db, c.get('edge'), version, features)
    const agents = features.includes('agent'),
      changes = service.boxes.routeChanges,
      known = c.req.header('if-none-match'),
      asked = Date.now()
    let seen = changes.generation,
      list = await service.routes(agents),
      took = Date.now() - asked
    const wait = Math.min(
      Number(c.req.header(ROUTES_WAIT_HEADER)),
      ROUTES_WAIT_MS,
    )
    if (Number.isSafeInteger(wait) && wait > 0) {
      // Held only while the edge already has this list. A change in this instance lists the
      // routes again, after a pause as long as listing them took, so a burst costs one listing.
      c.header(ROUTES_WAIT_HEADER, String(wait))
      while (
        known === `"${list.digest}"` &&
        (await changes.after(seen, asked + wait, c.req.raw.signal))
      ) {
        await pause(Math.max(ROUTES_GATHER_MS, took))
        seen = changes.generation
        const listing = Date.now()
        list = await service.routes(agents)
        took = Date.now() - listing
      }
    }
    c.header(ROUTES_VERSION_HEADER, String(list.version))
    c.header('etag', `"${list.digest}"`)
    if (known === `"${list.digest}"`)
      return c.body(null, StatusCodes.NOT_MODIFIED)
    return c.json({ routes: list.routes })
  })
  app.post('/wake', async (c) =>
    c.json(await service.wake(WakeRequest.parse(await c.req.json()).route)),
  )
  app.post('/ping-wake', async (c) => {
    const route = await service.route(
      WakeRequest.parse(await c.req.json()).route,
    )
    if (route?.state) service.begin(route)
    return c.json({ waking: Boolean(route?.state) })
  })
  app.post('/sessions', async (c) => {
    await service.session(c.get('edge'), SessionEvent.parse(await c.req.json()))
    return c.body(null, StatusCodes.NO_CONTENT)
  })
  app.post('/idle', async (c) => {
    await service.idle(IdleHint.parse(await c.req.json()).sandbox)
    return c.body(null, StatusCodes.NO_CONTENT)
  })
  app.post('/visits', async (c) => {
    for (const r of VisitReports.parse(await c.req.json()).reports)
      await event(service.db, `edge.${r.event}`, {
        workload: r.sandbox,
        data: { bytesUp: r.bytesUp, bytesDown: r.bytesDown },
      })
    return c.body(null, StatusCodes.NO_CONTENT)
  })
  return app
}
