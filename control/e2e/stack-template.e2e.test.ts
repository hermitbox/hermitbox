// SPDX-License-Identifier: AGPL-3.0-only
/** A warm project forks with an answering preview. Source changes reach that same preview. */
import { expect, test } from 'bun:test'
import { on, once } from 'node:events'
import { StatusCodes } from 'http-status-codes'
import WebSocket from 'ws'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import { MINUTE_MS, SECOND_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

test(
  'Next.js forks a ready project and hot reloads through its preview',
  async () => {
    const plan = builtinTemplate('nextjs')
    if (!plan?.from) throw new Error('Next.js project template is missing')
    await withStackDeployment(
      { allowedImages: defaultAllowedImages(false) },
      async (c) => {
        const box = await c.sdk.sandbox({ template: 'nextjs' })
        const preview = box.previewUrl
        if (typeof preview !== 'string')
          throw new Error('Sandbox has no project preview URL')
        const page = await c.app(preview)
        expect(page.status).toBe(StatusCodes.OK)
        const html = await page.text()
        expect(html).toContain('Welcome to Next.js')
        const asset = html.match(
          /<script[^>]+src="([^"]*\/_next\/static\/[^"]+)"/,
        )?.[1]
        if (!asset) throw new Error('The project page has no client JavaScript')
        const alias = new URL(
          `/sandboxes/${box.id}/ports/${plan.preview?.port}/`,
          c.origin,
        )
        for (const origin of [new URL(preview), alias]) {
          const script = new URL(asset, origin)
          const response = await c.app(script.href)
          expect(response.status).toBe(StatusCodes.OK)
          expect(response.headers.get('content-type')).toContain('javascript')
          const path = script.pathname.slice(
            0,
            script.pathname.indexOf('/_next/static/'),
          )
          const hot = new URL(`${path}/_next/hmr`, c.origin)
          hot.protocol = 'ws:'
          const ws = new WebSocket(hot.href, {
            headers: { host: origin.host, origin: origin.origin },
          })
          try {
            await once(ws, 'message', {
              signal: AbortSignal.timeout(30 * SECOND_MS),
            })
          } finally {
            ws.terminate()
          }
        }
        expect(await box.read('AGENTS.md')).toContain('npm run build')
        const file = 'app/page.jsx'
        const original = await box.read(file)
        expect(original).toContain('Welcome to Next.js')
        await box.write(
          file,
          original.replace('Welcome to Next.js', 'Hot reload verified'),
        )
        await until('Next.js hot reload', async () =>
          (await (await c.app(preview)).text()).includes('Hot reload verified'),
        )
      },
    )
  },
  10 * MINUTE_MS,
)

for (const [name, view] of [
  ['vite-react', 'src/App.jsx'],
  ['vue', 'src/App.vue'],
] as const) {
  test(
    `${name} forks a ready project and serves edited source through its preview`,
    async () => {
      const plan = builtinTemplate(name)
      if (!plan?.from) throw new Error(`Missing project ${name}`)
      await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
        const box = await c.sdk.sandbox({ template: name })
        if (!box.previewUrl) throw new Error('Missing ready preview')
        const url = box.previewUrl
        const response = await c.app(url)
        expect(response.status).toBe(StatusCodes.OK)
        const html = await response.text()
        const clientPath = html.match(
          /<script[^>]+src="([^"]*\/@vite\/client)"/,
        )?.[1]
        if (!clientPath) throw new Error('Missing Vite development client')
        const client = new URL(clientPath, url)
        const clientSource = await (await c.app(client.href)).text()
        const wsToken = clientSource.match(/const wsToken = "([^"]+)"/)?.[1]
        if (!wsToken) throw new Error('Missing Vite HMR token')
        const socketUrl = new URL(
          client.pathname.slice(0, -'@vite/client'.length),
          c.origin,
        )
        socketUrl.protocol = 'ws:'
        socketUrl.searchParams.set('token', wsToken)
        const socket = new WebSocket(socketUrl.href, 'vite-hmr', {
          headers: { host: client.host, origin: client.origin },
        })
        const base = url.endsWith('/') ? url : `${url}/`
        try {
          const signal = AbortSignal.timeout(30 * SECOND_MS)
          const [frame] = await once(socket, 'message', { signal })
          expect(JSON.parse(String(frame)).type).toBe('connected')
          for (const path of ['src/main.js', view]) {
            const module = await c.app(`${base}${path}`)
            expect(module.status).toBe(StatusCodes.OK)
            await module.text()
          }
          const source = await box.read(view)
          const text = 'Edited project title'
          const events = on(socket, 'message', { signal })
          try {
            await box.write(view, source.replace('Welcome to hermitbox', text))
            for await (const [data] of events) {
              const message = JSON.parse(String(data))
              if (message.type !== 'update') continue
              if (
                message.updates.some((part: { path: string }) =>
                  part.path.split('?')[0].endsWith(`/${view}`),
                )
              )
                break
            }
          } finally {
            await events.return?.()
          }
          await until('edited project module', async () =>
            (await (await c.app(`${base}${view}`)).text()).includes(text),
          )
        } finally {
          socket.terminate()
        }
        expect(await box.read('AGENTS.md')).toContain('npm run build')
      })
    },
    10 * MINUTE_MS,
  )
}

test(
  'a PostgreSQL-composed project starts with a usable private connection string',
  async () => {
    const plan = builtinTemplate('nextjs')
    if (!plan?.from) throw new Error('Missing Next.js project')
    await withStackDeployment(
      { allowedImages: defaultAllowedImages(false) },
      async (c) => {
        const services: 'postgres'[] = ['postgres']
        const options = { template: 'nextjs', services }
        const box = await c.sdk.sandbox(options)
        if (!box.previewUrl)
          throw new Error('The composed application has no ready preview')
        expect((await c.app(box.previewUrl)).status).toBe(StatusCodes.OK)
        const sql = await box.run([
          'sh',
          '-c',
          '/data/.hermitbox/services/postgres/bin/psql "$DATABASE_URL" -tAc "SELECT 42"',
        ])
        expect(sql.code).toBe(0)
        expect(sql.stdout.trim()).toBe('42')
      },
    )
  },
  10 * MINUTE_MS,
)

test(
  'a composed Redis cache serves a real key beside the ready application',
  async () => {
    await withStackDeployment(
      { allowedImages: defaultAllowedImages(false) },
      async (c) => {
        const options: Record<string, unknown> = {
          template: 'nextjs',
          services: ['redis'],
        }
        const box = await c.sdk.sandbox(options)
        if (!box.previewUrl) throw new Error('Missing composed app preview')
        expect((await c.app(box.previewUrl)).status).toBe(StatusCodes.OK)
        const result = await box.run([
          'sh',
          '-c',
          '/data/.hermitbox/services/redis-cli -u "$REDIS_URL" SET proof ready && /data/.hermitbox/services/redis-cli -u "$REDIS_URL" GET proof',
        ])
        expect(result.code).toBe(0)
        expect(result.stdout.trim().split('\n')).toEqual(['OK', 'ready'])
      },
    )
  },
  10 * MINUTE_MS,
)
