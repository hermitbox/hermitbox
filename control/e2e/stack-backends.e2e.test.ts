// SPDX-License-Identifier: AGPL-3.0-only
/** Fork each backend and observe a route edit at the same preview URL. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

for (const name of ['express', 'hono', 'fastify']) {
  test(
    `${name} forks a ready HTTP API and reloads source edits`,
    async () => {
      const plan = builtinTemplate(name)
      if (!plan?.from) throw new Error(`Missing backend project: ${name}`)
      await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
        const box = await c.sdk.sandbox({ template: name })
        if (!box.previewUrl) throw new Error(`Missing ${name} preview URL`)
        const url = box.previewUrl
        const response = await c.app(url)
        expect(response.status).toBe(StatusCodes.OK)
        expect(await response.json()).toEqual({
          message: 'Welcome to hermitbox',
        })
        expect(await box.read('AGENTS.md')).toContain('npm run build')
        const file = 'app.mjs'
        const source = await box.read(file)
        expect(source).toContain('Welcome to hermitbox')
        await box.write(
          file,
          source.replace('Welcome to hermitbox', 'Edited route'),
        )
        await until(`${name} route reload`, async () => {
          const changed = await c.app(url)
          return changed.ok && (await changed.json()).message === 'Edited route'
        })
      })
    },
    10 * MINUTE_MS,
  )
}
