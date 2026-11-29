// SPDX-License-Identifier: AGPL-3.0-only
/** A fork searches real project documents and sees an edited corpus through both previews. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'

for (const name of ['langgraph', 'llamaindex']) {
  test(
    `${name} serves its editable project search`,
    async () => {
      await withStackDeployment(
        { allowedImages: defaultAllowedImages(false) },
        async (c) => {
          const box = await c.sdk.sandbox({ template: name })
          if (!box.previewUrl) throw new Error('Missing search preview')
          const urls = [
            new URL(box.previewUrl),
            new URL(`/sandboxes/${box.id}/ports/8000/`, c.origin),
          ]
          for (const url of urls) {
            const start = await c.app(url.href)
            expect(start.status).toBe(StatusCodes.OK)
            expect(await start.text()).toContain('Project search')
            const response = await c.app(
              new URL('search?q=bicycle', url.href.replace(/\/?$/, '/')).href,
            )
            expect(response.status).toBe(StatusCodes.OK)
            expect((await response.json()).results[0].title).toBe(
              'Bicycle maintenance',
            )
          }
          await box.write(
            'documents.json',
            JSON.stringify([{ title: 'New note', text: 'waterwheel' }]),
          )
          for (const url of urls) {
            const response = await c.app(
              new URL('search?q=waterwheel', url.href.replace(/\/?$/, '/'))
                .href,
            )
            expect(response.status).toBe(StatusCodes.OK)
            expect((await response.json()).results).toEqual([
              { title: 'New note', text: 'waterwheel' },
            ])
          }
        },
      )
    },
    10 * MINUTE_MS,
  )
}
