// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http'
import { once } from 'node:events'

export async function listen(read, port, host) {
  const server = createServer(async (request, response) => {
    if (request.method !== 'GET' || new URL(request.url, 'http://localhost').pathname !== '/') {
      response.writeHead(404).end()
      return
    }
    try {
      const message = await read()
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ message }))
    } catch (error) {
      console.error('Cannot read the project message:', error.message)
      response.writeHead(500).end()
    }
  })
  const ready = once(server, 'listening')
  server.listen(port, host)
  await ready
  return server
}
