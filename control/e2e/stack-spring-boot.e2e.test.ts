// SPDX-License-Identifier: AGPL-3.0-only
/** Spring Boot rebuilds the Java controller behind both public preview URLs. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

test(
  'Spring Boot serves its compiled controller and reloads edits on both previews',
  async () => {
    const plan = builtinTemplate('spring-boot')
    if (!plan?.from || !plan.preview)
      throw new Error('Missing Spring Boot project')
    const { port } = plan.preview
    await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
      const box = await c.sdk.sandbox({ template: 'spring-boot' })
      if (!box.previewUrl) throw new Error('Missing Spring Boot preview')
      const alias = new URL(`/sandboxes/${box.id}/ports/${port}/`, c.origin)
      const urls = [box.previewUrl, alias.href]
      for (const url of urls) {
        const response = await c.app(url)
        expect(response.status).toBe(StatusCodes.OK)
        expect(await response.json()).toEqual({
          message: 'Welcome to hermitbox',
        })
      }
      const file = 'src/main/java/example/GreetingController.java'
      const source = await box.read(file)
      await box.write(
        file,
        source.replace('Welcome to hermitbox', 'Edited Spring Boot route'),
      )
      for (const url of urls) {
        // On one unit's CPU, Maven's package and the JVM's restart outlast the default wait.
        await until(
          'Spring Boot controller recompiles',
          async () => {
            const response = await c.app(url)
            return (
              response.ok &&
              (await response.json()).message === 'Edited Spring Boot route'
            )
          },
          2 * MINUTE_MS,
        )
      }
    })
  },
  10 * MINUTE_MS,
)
