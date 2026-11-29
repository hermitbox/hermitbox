// SPDX-License-Identifier: AGPL-3.0-only
/** A warm database fork evaluates and updates its nearest-neighbor SQL through the preview. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'

test(
  'the pgvector project serves an editable vector query on both previews',
  async () => {
    await withStackDeployment(
      { allowedImages: defaultAllowedImages(false) },
      async (c) => {
        const box = await c.sdk.sandbox({ template: 'pgvector' })
        if (!box.previewUrl) throw new Error('Missing pgvector preview')
        const urls = [
          box.previewUrl,
          new URL(`/sandboxes/${box.id}/ports/3000/`, c.origin).href,
        ]
        for (const [point, vector] of [
          ['Sun terrace', '[1,0,0]'],
          ['Rain garden', '[0,1,0]'],
        ]) {
          await box.write(
            'query.sql',
            `SELECT name FROM hermitbox_vector_samples ORDER BY location <-> '${vector}'::vector LIMIT 1;`,
          )
          for (const url of urls) {
            const result = await c.app(url)
            expect(result.status).toBe(StatusCodes.OK)
            expect((await result.json()).message).toBe(point)
          }
        }
        const version = await box.run([
          'sh',
          '-ec',
          `.hermitbox/services/postgres/bin/psql "$DATABASE_URL" -XAt -c "SELECT extversion FROM pg_extension WHERE extname='vector'"`,
        ])
        expect(version.code).toBe(0)
        expect(version.stdout.trim()).toBe('0.8.7')
        expect(
          await box.read(
            '.hermitbox/services/postgres/share/doc/pgvector-copyright',
          ),
        ).toContain('License: PostgreSQL')
      },
    )
  },
  10 * MINUTE_MS,
)
