// SPDX-License-Identifier: AGPL-3.0-only
/** Each fork searches a real persisted collection and sees its project vector edits. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'

for (const name of ['qdrant', 'chroma']) {
  test(
    `${name} queries and updates its local vector collection through both previews`,
    async () => {
      await withStackDeployment(
        { allowedImages: defaultAllowedImages(false) },
        async (c) => {
          const box = await c.sdk.sandbox({ template: name })
          if (!box.previewUrl) throw new Error('Missing vector preview')
          const urls = [
            new URL(box.previewUrl),
            new URL(`/sandboxes/${box.id}/ports/8000/`, c.origin),
          ]
          for (const url of urls) {
            const page = await c.app(url.href)
            expect(page.status).toBe(StatusCodes.OK)
            expect(await page.text()).toContain('Vector search')
          }
          async function search(title: string, vector = '1,0,0') {
            for (const url of urls) {
              const endpoint = new URL(
                `nearest?v=${vector}`,
                url.href.replace(/\/?$/, '/'),
              )
              const response = await c.app(endpoint.href)
              expect(response.status).toBe(StatusCodes.OK)
              expect((await response.json()).nearest).toEqual([title])
            }
          }
          await search('Sun terrace')
          const id = crypto.randomUUID()
          const insert =
            name === 'chroma'
              ? "db.client().get_collection('hermitbox_samples', embedding_function=None).upsert(ids=[key], embeddings=[[20,20,20]], metadatas=[{'kind':'custom'}])"
              : "db.call(db.collection + '/points?wait=true', 'PUT', {'points':[{'id':key, 'vector':[20,20,20], 'payload':{'kind':'custom'}}]})"
          const custom = await box.run([
            '.venv/bin/python',
            '-c',
            `import database as db,sys; key=sys.argv[1]; ${insert}`,
            id,
          ])
          expect(custom.code).toBe(0)
          await search(id, '20,20,20')
          await box.write(
            'vectors.json',
            JSON.stringify([
              { id: 'wetland', title: 'Wetland', vector: [1, 0, 0] },
            ]),
          )
          await search('Wetland')
          await search(id, '20,20,20')
        },
      )
    },
    10 * MINUTE_MS,
  )
}
