// SPDX-License-Identifier: AGPL-3.0-only
/** The public project call opens a confined browser on the real edited page. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'

for (const name of ['playwright', 'puppeteer', 'browser-use']) {
  test(
    `${name} drives its project page and captures the edited view`,
    async () => {
      await withStackDeployment(
        {
          nativeTools: true,
          allowedImages: defaultAllowedImages(false),
        },
        async (c) => {
          const box = await c.sdk.sandbox({ template: name })
          expect(box.guarantees?.['browser-sandbox']).toBe(true)
          if (!box.previewUrl)
            throw new Error('Missing browser project preview')
          const urls = [
            new URL(box.previewUrl),
            new URL(`/sandboxes/${box.id}/ports/8000/`, c.origin),
          ]
          const page = await box.read('page.html')
          for (const heading of ['Garden counter', 'New garden']) {
            await box.write(
              'page.html',
              page.replaceAll('Garden counter', heading),
            )
            for (const url of urls) {
              const endpoint = new URL('run', url.href.replace(/\/?$/, '/'))
              const result = await fetch(new URL(endpoint.pathname, c.origin), {
                method: 'POST',
                headers: { host: endpoint.host },
              })
              expect(result.status).toBe(StatusCodes.OK)
              const rendered = await result.json()
              expect(rendered.heading).toBe(heading)
              expect(rendered.count).toBe('1')
              expect(
                Buffer.from(rendered.screenshot, 'base64')
                  .subarray(0, 8)
                  .toString('hex'),
              ).toBe('89504e470d0a1a0a')
            }
          }
        },
      )
    },
    12 * MINUTE_MS,
  )
}
