// SPDX-License-Identifier: AGPL-3.0-only
/** Rust and Axum rebuild native applications behind both public preview URLs. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

for (const name of ['rust', 'axum']) {
  test(
    `${name} serves its native binary and reloads edits on both previews`,
    async () => {
      const plan = builtinTemplate(name)
      if (!plan?.from || !plan.preview) throw new Error('Missing Rust project')
      const { port } = plan.preview
      await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
        const box = await c.sdk.sandbox({ template: name })
        if (!box.previewUrl) throw new Error('Missing Rust preview')
        const alias = new URL(`/sandboxes/${box.id}/ports/${port}/`, c.origin)
        const urls = [box.previewUrl, alias.href]
        for (const url of urls) {
          const response = await c.app(url)
          expect(response.status).toBe(StatusCodes.OK)
          expect(await response.json()).toEqual({ message: 'Ready to edit' })
        }
        const file = 'src/main.rs'
        const source = await box.read(file)
        await box.write(
          file,
          source.replace('Ready to edit', 'Edited Rust route'),
        )
        for (const url of urls) {
          await until('Rust binary recompiles', async () => {
            const response = await c.app(url)
            return (
              response.ok &&
              (await response.json()).message === 'Edited Rust route'
            )
          })
        }
      })
    },
    10 * MINUTE_MS,
  )
}
