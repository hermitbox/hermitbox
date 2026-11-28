// SPDX-License-Identifier: Apache-2.0
import { serve } from '@hono/node-server'
import { Hono } from 'hono'

export function listen(port, host) {
  const app = new Hono()
  app.get('/', (c) => c.json({ message: 'Welcome to hermitbox' }))
  return serve({ fetch: app.fetch, port, hostname: host })
}
