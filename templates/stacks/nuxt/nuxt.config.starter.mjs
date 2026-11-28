// SPDX-License-Identifier: Apache-2.0
import { defineNuxtConfig } from 'nuxt/config'

const mount = process.env.HERMITBOX_PREVIEW_PATH || ''
let detach

export default defineNuxtConfig({
  compatibilityDate: '2026-11-25',
  devtools: { enabled: false },
  devServer: {
    host: '127.0.0.1',
    port: Number(process.env.PORT || 3000),
    ...(mount ? { errorChannel: `${mount}/__nuxt_dev__/error` } : {}),
  },
  app: { baseURL: mount || '/' },
  vite: { server: { allowedHosts: process.env.HERMITBOX_PREVIEW_HOST ? [process.env.HERMITBOX_PREVIEW_HOST] : [] } },
  hooks: {
    listen(server) {
      if (!mount) return
      // The preview edge strips the mount from page requests and WebSocket upgrades.
      const restore = (request) => {
        request.url = mount + (request.url || '/')
      }
      server.prependListener('request', restore)
      server.prependListener('upgrade', restore)
      detach = () => {
        server.removeListener('request', restore)
        server.removeListener('upgrade', restore)
      }
    },
    close() {
      detach?.()
    },
  },
})
