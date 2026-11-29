// SPDX-License-Identifier: AGPL-3.0-only
/** Expo serves the web bundle and edits through the mounted sandbox edge. */
import { expect, test } from 'bun:test'
import { on, once } from 'node:events'
import { StatusCodes } from 'http-status-codes'
import WebSocket from 'ws'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { MINUTE_MS, SECOND_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

test(
  'Expo web serves its bundled app and delivers an edited module over the mounted Metro socket',
  async () => {
    const plan = builtinTemplate('expo-web')
    if (!plan?.from || !plan.preview)
      throw new Error('Missing Expo web project')
    const { port } = plan.preview
    await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
      const box = await c.sdk.sandbox({ template: 'expo-web' })
      if (!box.previewUrl) throw new Error('Missing Expo web preview')
      const alias = new URL(`/sandboxes/${box.id}/ports/${port}/`, c.origin)
      let bundle: URL | undefined
      for (const url of [new URL(box.previewUrl), alias]) {
        const response = await c.app(url.href)
        expect(response.status).toBe(StatusCodes.OK)
        const html = await response.text()
        const entry = html.match(/<script[^>]+src="([^"]+\.bundle[^"]*)"/)?.[1]
        if (!entry)
          throw new Error('Missing Expo web bundle in the returned HTML')
        bundle = new URL(entry.replaceAll('&amp;', '&'), url)
        const js = await c.app(bundle.href)
        expect(js.status).toBe(StatusCodes.OK)
        expect(await js.text()).toContain('Welcome to hermitbox')
      }
      if (!bundle) throw new Error('Missing mounted Expo web bundle')
      const url = bundle.href
      const source = await box.read('App.jsx')
      const title = 'Edited Expo page'
      const hot = new URL('hot', alias)
      hot.protocol = 'ws:'
      const socket = new WebSocket(hot.href, {
        headers: { origin: alias.origin },
      })
      try {
        const signal = AbortSignal.timeout(30 * SECOND_MS)
        await once(socket, 'open', { signal })
        const events = on(socket, 'message', { signal })
        socket.send(
          JSON.stringify({ type: 'register-entrypoints', entryPoints: [url] }),
        )
        let updated = false
        try {
          for await (const [data] of events) {
            const frame = JSON.parse(String(data))
            if (frame.type === 'error')
              throw new Error(JSON.stringify(frame.body))
            if (frame.type === 'bundle-registered') {
              await box.write(
                'App.jsx',
                source.replace('Welcome to hermitbox', title),
              )
            } else if (
              frame.type === 'update' &&
              !frame.body.isInitialUpdate &&
              frame.body.modified.some((item: { module: [number, string] }) =>
                item.module[1].includes(title),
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
      await until('Expo web rebuild', async () =>
        (await (await c.app(url)).text()).includes(title),
      )
    })
  },
  10 * MINUTE_MS,
)
