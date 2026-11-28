// SPDX-License-Identifier: Apache-2.0
/** The edge removes the preview's mount path before forwarding HTTP and WebSocket requests.
 * Next's basePath keeps links and assets on that same sandbox when the origin is shared. */
const { createServer } = require('node:http')
const next = require('next')
const config = require('./next.config.js')

const hostname = '127.0.0.1'
const port = Number(process.env.PORT || 3000)
const server = createServer()
const app = next({ dev: true, hostname, port, httpServer: server })
const handle = app.getRequestHandler()

function restoreBasePath(request) {
  if (!config.basePath) return
  const path = request.url || '/'
  const suffix = path === '/' || path.startsWith('/?') ? path.slice(1) : path
  request.url = config.basePath + suffix
}
server.on('request', (request, response) => {
  restoreBasePath(request)
  void handle(request, response)
})
server.on('upgrade', restoreBasePath)
app.prepare().then(() => server.listen(port, hostname)).catch(error => {
  console.error(error)
  process.exitCode = 1
})
