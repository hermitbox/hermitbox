// SPDX-License-Identifier: AGPL-3.0-only
/** Laravel reloads its application controller behind both public preview URLs. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

test(
  'Laravel serves its API controller and reloads edits on both previews',
  async () => {
    const plan = builtinTemplate('laravel')
    if (!plan?.from || !plan.preview) throw new Error('Missing Laravel project')
    const { port } = plan.preview
    await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
      const box = await c.sdk.sandbox({ template: 'laravel' })
      if (!box.previewUrl) throw new Error('Missing Laravel preview')
      const alias = new URL(`/sandboxes/${box.id}/ports/${port}/`, c.origin)
      const urls = [box.previewUrl, alias.href]
      for (const url of urls) {
        const response = await c.app(url)
        expect(response.status).toBe(StatusCodes.OK)
        expect(await response.json()).toEqual({
          message: 'Welcome to hermitbox',
        })
      }
      const file = 'app/Http/Controllers/GreetingController.php'
      const source = await box.read(file)
      await box.write(
        file,
        source.replace('Welcome to hermitbox', 'Edited Laravel route'),
      )
      for (const url of urls) {
        await until('Laravel controller reloads', async () => {
          const response = await c.app(url)
          return (
            response.ok &&
            (await response.json()).message === 'Edited Laravel route'
          )
        })
      }
      const result = await box.run([
        'php',
        '.hermitbox/composer.phar',
        '--no-plugins',
        'test',
      ])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('Unexpected greeting')
    })
  },
  10 * MINUTE_MS,
)
