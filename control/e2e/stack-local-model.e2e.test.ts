// SPDX-License-Identifier: AGPL-3.0-only
/** The CPU server fork answers a real inference request and serves edited project content. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'

test(
  'the llama.cpp CPU model answers through the fork preview',
  async () => {
    await withStackDeployment(
      { allowedImages: defaultAllowedImages(false) },
      async (c) => {
        const box = await c.sdk.sandbox({ template: 'llama-cpp' })
        if (!box.previewUrl) throw new Error('Missing model preview')
        const urls = [
          new URL(box.previewUrl),
          new URL(`/sandboxes/${box.id}/ports/8080/`, c.origin),
        ]
        for (const url of urls) {
          const initial = await c.app(url.href)
          expect(initial.status).toBe(StatusCodes.OK)
          expect(await initial.text()).toContain('Local model chat')
          const health = await c.app(
            new URL('health', url.href.replace(/\/?$/, '/')).href,
          )
          expect((await health.json()).status).toBe('ok')
        }
        const endpoint = new URL(
          'v1/chat/completions',
          urls[0].href.replace(/\/?$/, '/'),
        )
        const response = await fetch(new URL(endpoint.pathname, c.origin), {
          method: 'POST',
          headers: { host: endpoint.host, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'smollm2',
            messages: [{ role: 'user', content: 'Name a fruit.' }],
            max_tokens: 12,
            temperature: 0,
          }),
        })
        expect(response.status).toBe(StatusCodes.OK)
        const completion = await response.json()
        expect(
          completion.choices[0].message.content.trim().length,
        ).toBeGreaterThan(0)
        expect(completion.usage.completion_tokens).toBeGreaterThan(0)
        const page = await box.read('public/index.html')
        await box.write(
          'public/index.html',
          page.replaceAll('Local model chat', 'Edited local chat'),
        )
        for (const url of urls)
          expect(await (await c.app(url.href)).text()).toContain(
            'Edited local chat',
          )
      },
    )
  },
  12 * MINUTE_MS,
)
