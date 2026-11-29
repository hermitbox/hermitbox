// SPDX-License-Identifier: AGPL-3.0-only
/** Nuxt renders the edited Vue page and serves its client assets through the edge. */
import { expect, test } from 'bun:test'
import { on, once } from 'node:events'
import { StatusCodes } from 'http-status-codes'
import WebSocket from 'ws'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { MINUTE_MS, SECOND_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

test(
  'Nuxt forks a ready app and serves its client and edited page on both previews',
  async () => {
    const plan = builtinTemplate('nuxt')
    if (!plan?.from || !plan.preview) throw new Error('Missing Nuxt project')
    const { port } = plan.preview
    await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
      const box = await c.sdk.sandbox({ template: 'nuxt' })
      if (!box.previewUrl) throw new Error('Missing Nuxt preview')
      const alias = new URL(`/sandboxes/${box.id}/ports/${port}/`, c.origin)
      const urls = [new URL(box.previewUrl), alias]
      for (const url of urls) {
        const response = await c.app(url.href)
        expect(response.status).toBe(StatusCodes.OK)
        const html = await response.text()
        expect(html).toContain('Welcome to hermitbox')
        const client = html.match(/<script[^>]+src="([^"]+@vite\/client)"/)?.[1]
        if (!client) throw new Error('Missing Nuxt development client')
        const module = await c.app(new URL(client, url).href)
        expect(module.status).toBe(StatusCodes.OK)
        expect(module.headers.get('content-type')).toContain('javascript')
        await module.arrayBuffer()
      }
      const client = await c.app(new URL('_nuxt/@vite/client', alias).href)
      const token = (await client.text()).match(
        /const wsToken = "([^"]+)"/,
      )?.[1]
      if (!token) throw new Error('Missing Nuxt development socket token')
      const hot = new URL('_nuxt/', alias)
      hot.protocol = 'ws:'
      hot.searchParams.set('token', token)
      const socket = new WebSocket(hot.href, 'vite-hmr', {
        headers: { origin: alias.origin },
      })
      try {
        const signal = AbortSignal.timeout(30 * SECOND_MS)
        const [connected] = await once(socket, 'message', { signal })
        expect(JSON.parse(String(connected)).type).toBe('connected')
        const page = await c.app(new URL('_nuxt/app.vue', alias).href)
        expect(page.status).toBe(StatusCodes.OK)
        await page.arrayBuffer()
        const events = on(socket, 'message', { signal })
        try {
          const file = 'app/app.vue'
          const source = await box.read(file)
          await box.write(
            file,
            source.replace('Welcome to hermitbox', 'Edited Nuxt page'),
          )
          let updated = false
          for await (const [data] of events) {
            const frame = JSON.parse(String(data))
            if (
              frame.type === 'update' &&
              frame.updates.some(
                (item: { path: string }) => item.path === '/app.vue',
              )
            ) {
              updated = true
              break
            }
          }
          expect(updated).toBe(true)
        } finally {
          await events.return?.()
        }
      } finally {
        socket.terminate()
      }
      for (const url of urls)
        await until('Nuxt page reload', async () =>
          (await (await c.app(url.href)).text()).includes('Edited Nuxt page'),
        )
    })
  },
  10 * MINUTE_MS,
)
