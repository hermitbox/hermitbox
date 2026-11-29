// SPDX-License-Identifier: AGPL-3.0-only
/** Rails reloads its application controller behind both public preview URLs. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

test(
  'Rails serves its API controller and reloads edits on both previews',
  async () => {
    const plan = builtinTemplate('rails')
    if (!plan?.from || !plan.preview) throw new Error('Missing Rails project')
    const { port } = plan.preview
    await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
      const box = await c.sdk.sandbox({ template: 'rails' })
      if (!box.previewUrl) throw new Error('Missing Rails preview')
      const alias = new URL(`/sandboxes/${box.id}/ports/${port}/`, c.origin)
      const urls = [box.previewUrl, alias.href]
      for (const url of urls) {
        const response = await c.app(url)
        expect(response.status).toBe(StatusCodes.OK)
        expect(await response.json()).toEqual({
          message: 'Welcome to hermitbox',
        })
      }
      const file = 'app/controllers/greetings_controller.rb'
      const source = await box.read(file)
      await box.write(
        file,
        source.replace('Welcome to hermitbox', 'Edited Rails route'),
      )
      for (const url of urls) {
        await until('Rails controller reloads', async () => {
          const response = await c.app(url)
          return (
            response.ok &&
            (await response.json()).message === 'Edited Rails route'
          )
        })
      }
    })
  },
  10 * MINUTE_MS,
)
