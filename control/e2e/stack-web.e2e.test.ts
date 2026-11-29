// SPDX-License-Identifier: AGPL-3.0-only
/** Render the edited full-stack page through the edge and fetch its development client. */
import { expect, test } from 'bun:test'
import { on, once } from 'node:events'
import { StatusCodes } from 'http-status-codes'
import WebSocket from 'ws'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { MINUTE_MS, SECOND_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

for (const [name, file] of [
  ['sveltekit', 'src/routes/+page.svelte'],
] as const) {
  test(
    `${name} serves its page and client, then reloads the edited page`,
    async () => {
      const plan = builtinTemplate(name)
      if (!plan?.from || !plan.preview)
        throw new Error(`Missing ${name} project`)
      const { port } = plan.preview
      await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
        const box = await c.sdk.sandbox({ template: name })
        if (!box.previewUrl) throw new Error(`Missing ${name} preview URL`)
        const preview = box.previewUrl
        const alias = new URL(`/sandboxes/${box.id}/ports/${port}/`, c.origin)
        for (const url of [new URL(preview), alias]) {
          const response = await c.app(url.href)
          expect(response.status).toBe(StatusCodes.OK)
          const html = await response.text()
          expect(html).toContain('Welcome to hermitbox')
          const client = html.match(
            /import\("([^"]+\/client\/entry\.js)"\)/,
          )?.[1]
          if (!client)
            throw new Error('The rendered page has no SvelteKit client entry')
          const module = await c.app(new URL(client, url).href)
          expect(module.status).toBe(StatusCodes.OK)
          expect(module.headers.get('content-type')).toContain('javascript')
          await module.arrayBuffer()
        }
        const client = await c.app(new URL('@vite/client', alias).href)
        const token = (await client.text()).match(
          /const wsToken = "([^"]+)"/,
        )?.[1]
        if (!token) throw new Error('Missing Vite HMR token')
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
          const pageModule = await c.app(new URL(file, alias).href)
          expect(pageModule.status).toBe(StatusCodes.OK)
          await pageModule.arrayBuffer()
          const source = await box.read(file)
          const events = on(socket, 'message', { signal })
          try {
            await box.write(
              file,
              source.replace('Welcome to hermitbox', 'Edited project title'),
            )
            let updated = false
            for await (const [data] of events) {
              const message = JSON.parse(String(data))
              if (
                message.type === 'update' &&
                message.updates.some((part: { path: string }) =>
                  part.path.split('?')[0].endsWith(`/${file}`),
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
        await until(`${name} page reload`, async () =>
          (await (await c.app(preview)).text()).includes(
            'Edited project title',
          ),
        )
      })
    },
    10 * MINUTE_MS,
  )
}
