// SPDX-License-Identifier: AGPL-3.0-only
/** Each SDK must generate with the live local CPU model in its actual warmed sandbox. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'

for (const name of ['ai-sdk-chat', 'mastra', 'openai-agents', 'crewai']) {
  test(
    `${name} answers from its local model and serves live project edits`,
    async () => {
      await withStackDeployment(
        { allowedImages: defaultAllowedImages(false) },
        async (c) => {
          const box = await c.sdk.sandbox({ template: name })
          if (!box.previewUrl) throw new Error('Missing local chat preview')
          const mounted = new URL(`/sandboxes/${box.id}/ports/8000/`, c.origin)
          const urls = [new URL(box.previewUrl), mounted]
          for (const url of urls) {
            const endpoint = new URL('chat', url.href.replace(/\/?$/, '/'))
            const answer = await fetch(new URL(endpoint.pathname, c.origin), {
              method: 'POST',
              headers: {
                host: endpoint.host,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ message: 'Name a fruit in a few words.' }),
            })
            expect(answer.status).toBe(StatusCodes.OK)
            expect((await answer.json()).answer.trim().length).toBeGreaterThan(
              0,
            )
          }
          const page = await box.read('public/index.html')
          await box.write(
            'public/index.html',
            page.replace('</h1>', ' project edit</h1>'),
          )
          for (const url of urls)
            expect(await (await c.app(url.href)).text()).toContain(
              'project edit</h1>',
            )
        },
      )
    },
    10 * MINUTE_MS,
  )
}
