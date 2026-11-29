// SPDX-License-Identifier: AGPL-3.0-only
/** Astro's HTML, development client and page edits travel through the real preview edge. */
import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { StatusCodes } from 'http-status-codes'
import WebSocket from 'ws'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { MINUTE_MS, SECOND_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

test(
  'Astro forks a ready page and serves edited content at both preview URLs',
  async () => {
    const plan = builtinTemplate('astro')
    if (!plan?.from || !plan.preview) throw new Error('Missing Astro project')
    const { port } = plan.preview
    await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
      const box = await c.sdk.sandbox({ template: 'astro' })
      if (!box.previewUrl) throw new Error('Missing Astro preview')
      const alias = new URL(`/sandboxes/${box.id}/ports/${port}/`, c.origin)
      const urls = [new URL(box.previewUrl), alias]
      for (const url of urls) {
        const response = await c.app(url.href)
        expect(response.status).toBe(StatusCodes.OK)
        const html = await response.text()
        expect(html).toContain('Welcome to hermitbox')
        const client = html.match(
          /<script[^>]+src="([^"]*\/@vite\/client)"/,
        )?.[1]
        if (!client) throw new Error('Missing Astro development client')
        const module = await c.app(new URL(client, url).href)
        expect(module.status).toBe(StatusCodes.OK)
        expect(module.headers.get('content-type')).toContain('javascript')
        await module.arrayBuffer()
      }
      const client = await c.app(new URL('@vite/client', alias).href)
      const token = (await client.text()).match(
        /const wsToken = "([^"]+)"/,
      )?.[1]
      if (!token) throw new Error('Missing Astro development socket token')
      const hot = new URL(alias)
      hot.protocol = 'ws:'
      hot.searchParams.set('token', token)
      const socket = new WebSocket(hot.href, 'vite-hmr', {
        headers: { origin: alias.origin },
      })
      try {
        const signal = AbortSignal.timeout(30 * SECOND_MS)
        const [connected] = await once(socket, 'message', { signal })
        expect(JSON.parse(String(connected)).type).toBe('connected')
        const file = 'src/pages/index.astro'
        const source = await box.read(file)
        const updated = once(socket, 'message', { signal })
        await box.write(
          file,
          source.replace('Welcome to hermitbox', 'Edited Astro page'),
        )
        const [message] = await updated
        expect(JSON.parse(String(message)).type).toBe('full-reload')
      } finally {
        socket.terminate()
      }
      for (const url of urls)
        await until('Astro page reload', async () =>
          (await (await c.app(url.href)).text()).includes('Edited Astro page'),
        )
    })
  },
  10 * MINUTE_MS,
)
