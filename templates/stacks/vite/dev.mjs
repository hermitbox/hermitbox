// SPDX-License-Identifier: Apache-2.0
/** The preview proxy removes its mount prefix. Vite uses that prefix for assets and HMR. */
import { createServer } from 'node:http'
import { createServer as createViteServer } from 'vite'

const port = Number(process.env.PORT || 5173)
const mount = process.env.HERMITBOX_PREVIEW_PATH || ''
const server = createServer()
const restoreMount = (request) => {
  if (mount) request.url = mount + (request.url || '/')
}
server.on('upgrade', restoreMount)
const vite = await createViteServer({
  server: {
    middlewareMode: true,
    hmr: { server },
    allowedHosts: process.env.HERMITBOX_PREVIEW_HOST ? [process.env.HERMITBOX_PREVIEW_HOST] : [],
  },
})
server.on('request', (request, response) => {
  restoreMount(request)
  vite.middlewares(request, response)
})
server.listen(port, '127.0.0.1')
