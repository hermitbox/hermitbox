// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'astro/config'

const mount = process.env.HERMITBOX_PREVIEW_PATH || ''

export default defineConfig({
  // The toolbar injects an inline bootstrap with a broken source URL under a Vite base.
  devToolbar: { enabled: !mount },
  server: { host: '127.0.0.1', port: Number(process.env.PORT || 4321) },
  vite: {
    ...(mount ? { base: mount } : {}),
    server: { allowedHosts: process.env.HERMITBOX_PREVIEW_HOST ? [process.env.HERMITBOX_PREVIEW_HOST] : [] },
    plugins: [{
      name: 'hermitbox-preview-mount',
      configureServer(server) {
        if (!mount) return
        // The edge strips the mount. Restore it before Vite routes HTTP and HMR.
        const restore = (request) => {
          request.url = mount + (request.url || '/')
        }
        server.httpServer.prependListener('request', restore)
        server.httpServer.prependListener('upgrade', restore)
      },
    }],
  },
})
