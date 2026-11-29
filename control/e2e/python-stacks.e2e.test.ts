// SPDX-License-Identifier: AGPL-3.0-only
/** The normal SDK returns a functioning preview and the running project reloads edited source. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

for (const name of ['flask', 'fastapi', 'django', 'python']) {
  test(
    `${name} serves edited application content on its preview`,
    async () => {
      await withStackDeployment(
        { allowedImages: defaultAllowedImages(false) },
        async (c) => {
          const box = await c.sdk.sandbox({ template: name })
          const url = box.previewUrl
          if (!url) throw new Error('Missing Python preview')
          const page = await c.app(url)
          expect(page.status).toBe(StatusCodes.OK)
          expect(await page.text()).toContain('Ready to edit')
          if (name === 'python') {
            expect(
              (
                await c.app(
                  new URL('test_app.py', url.endsWith('/') ? url : `${url}/`)
                    .href,
                )
              ).status,
            ).toBe(StatusCodes.NOT_FOUND)
          }
          const file = name === 'python' ? 'public/index.html' : 'app.py'
          const source = await box.read(file)
          expect(source).toContain('Ready to edit')
          await box.write(
            file,
            source.replace('Ready to edit', 'Edited Python preview'),
          )
          await until('updated Python preview', async () =>
            (await (await c.app(url)).text()).includes('Edited Python preview'),
          )
        },
      )
    },
    10 * MINUTE_MS,
  )
}
