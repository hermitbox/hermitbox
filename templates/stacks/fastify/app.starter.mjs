// SPDX-License-Identifier: Apache-2.0
import Fastify from 'fastify'

export async function listen(port, host) {
  const app = Fastify()
  app.get('/', async () => ({ message: 'Welcome to hermitbox' }))
  await app.listen({ port, host })
  return app.server
}
