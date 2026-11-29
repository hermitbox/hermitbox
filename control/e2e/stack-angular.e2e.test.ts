// SPDX-License-Identifier: AGPL-3.0-only
/** Expose the Angular application's real entry, compiled component and changed template. */
import { expect, test } from 'bun:test'
import { on, once } from 'node:events'
import { StatusCodes } from 'http-status-codes'
import WebSocket from 'ws'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { MINUTE_MS, SECOND_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

test(
  'Angular forks a ready project and compiles template edits through the preview',
  async () => {
    const plan = builtinTemplate('angular')
    if (!plan?.from || !plan.preview) throw new Error('Missing Angular project')
    const { port } = plan.preview
    await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
      const box = await c.sdk.sandbox({ template: 'angular' })
      if (!box.previewUrl) throw new Error('Missing Angular preview')
      const alias = new URL(`/sandboxes/${box.id}/ports/${port}/`, c.origin)
      for (const url of [new URL(box.previewUrl), alias]) {
        const page = await c.app(url.href)
        expect(page.status).toBe(StatusCodes.OK)
        const html = await page.text()
        expect(html).toContain('<app-root>')
        const entry = html.match(
          /<script[^>]+src="([^"]*\/src\/main\.ts)"/,
        )?.[1]
        if (!entry) throw new Error('Missing Angular development entry')
        const module = await c.app(new URL(entry, url).href)
        expect(module.status).toBe(StatusCodes.OK)
        expect(module.headers.get('content-type')).toContain('javascript')
        await module.arrayBuffer()
      }
      const component = new URL('src/app.ts', alias)
      expect(await (await c.app(component.href)).text()).toContain(
        'Welcome to hermitbox',
      )
      const client = await c.app(new URL('@vite/client', alias).href)
      const token = (await client.text()).match(
        /const wsToken = "([^"]+)"/,
      )?.[1]
      if (!token) throw new Error('Missing Angular development socket token')
      const hot = new URL(alias)
      hot.protocol = 'ws:'
      hot.searchParams.set('token', token)
      const socket = new WebSocket(hot.href, 'vite-hmr', {
        headers: { origin: alias.origin },
      })
      try {
        const signal = AbortSignal.timeout(30 * SECOND_MS)
        const [frame] = await once(socket, 'message', { signal })
        expect(JSON.parse(String(frame)).type).toBe('connected')
        const events = on(socket, 'message', { signal })
        try {
          const file = 'src/app.html'
          const source = await box.read(file)
          await box.write(
            file,
            source.replace('Welcome to hermitbox', 'Edited Angular page'),
          )
          let updated = false
          for await (const [data] of events) {
            const frame = JSON.parse(String(data))
            if (
              frame.type === 'custom' &&
              frame.event === 'angular:component-update' &&
              decodeURIComponent(frame.data.id) === 'src/app.ts@App'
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
      await until('Angular template reload', async () =>
        (await (await c.app(component.href)).text()).includes(
          'Edited Angular page',
        ),
      )
    })
  },
  10 * MINUTE_MS,
)
