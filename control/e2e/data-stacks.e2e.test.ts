// SPDX-License-Identifier: AGPL-3.0-only
/** Changing a fork's SQL and data updates its public preview without changing its prepared snapshot. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import type { Sandbox } from '../../sdk/typescript/src/index.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'

for (const name of ['sqlite', 'duckdb']) {
  test(
    `${name} forks the seeded project, serves its query and keeps writes local`,
    async () => {
      await withStackDeployment(
        { allowedImages: defaultAllowedImages(false) },
        async (c) => {
          const box = await c.sdk.sandbox({ template: name })
          const preview = async (sandbox: Sandbox) => {
            if (!sandbox.previewUrl) throw new Error('Missing database preview')
            const response = await c.app(sandbox.previewUrl)
            expect(response.status).toBe(StatusCodes.OK)
            return response.json()
          }
          const initial = {
            columns: ['item', 'quantity'],
            rows: [
              ['apples', 3],
              ['pears', 5],
            ],
          }
          expect(await preview(box)).toEqual(initial)
          const result = await box.run([
            name === 'duckdb' ? '/data/.venv/bin/python' : 'python',
            '-c',
            `import database; db = database.connect(database.DATABASE, readonly=False); db.execute("UPDATE inventory SET quantity=7 WHERE item='pears'"); db.commit(); db.close()`,
          ])
          expect(result.code).toBe(0)
          await box.write(
            'query.sql',
            'SELECT SUM(quantity) AS stock FROM inventory',
          )
          expect(await preview(box)).toEqual({
            columns: ['stock'],
            rows: [[10]],
          })
          await box.delete()
          const other = await c.sdk.sandbox({ template: name })
          expect(await preview(other)).toEqual(initial)
        },
      )
    },
    10 * MINUTE_MS,
  )
}
