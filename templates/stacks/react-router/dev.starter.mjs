// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'vite'

const mount = process.env.HERMITBOX_PREVIEW_PATH || ''
const vite = await createServer({
  server: {
    host: '127.0.0.1',
    port: Number(process.env.PORT || 5173),
    strictPort: true,
    allowedHosts: process.env.HERMITBOX_PREVIEW_HOST ? [process.env.HERMITBOX_PREVIEW_HOST] : [],
  },
})
if (mount) {
  const restore = (request) => { request.url = mount + (request.url || '/') }
  vite.httpServer.prependListener('request', restore)
  vite.httpServer.prependListener('upgrade', restore)
}
await vite.listen()
