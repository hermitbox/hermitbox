// SPDX-License-Identifier: AGPL-3.0-only
/** Each fork serves the project query against its own persisted MongoDB inventory. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import type { Sandbox } from '../../sdk/typescript/src/index.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'

test(
  'MongoDB previews apply editable filters to real fork-local data',
  async () => {
    const plan = builtinTemplate('mongodb')
    if (!plan?.from || !plan.preview) throw new Error('Missing MongoDB project')
    await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
      async function check(sandbox: Sandbox, rows: unknown[]) {
        if (!sandbox.previewUrl) throw new Error('Missing MongoDB preview')
        const alias = new URL(`/sandboxes/${sandbox.id}/ports/8000/`, c.origin)
        for (const url of [sandbox.previewUrl, alias.href]) {
          const response = await c.app(url)
          expect(response.status).toBe(StatusCodes.OK)
          expect((await response.json()).rows).toEqual(rows)
        }
      }
      let box = await c.sdk.sandbox({ template: 'mongodb' })
      const seed = [
        { item: 'apples', quantity: 3 },
        { item: 'pears', quantity: 5 },
      ]
      await check(box, seed)
      const update = await box.run([
        'mongosh',
        '--norc',
        '--quiet',
        'mongodb://%2Fdata%2F.hermitbox%2Fmongodb%2Fdb.sock/hermitbox?directConnection=true',
        '--eval',
        "db.inventory.updateOne({_id:'apples'}, {$set:{quantity:9}})",
      ])
      expect(update.code).toBe(0)
      await box.write(
        'query.json',
        JSON.stringify({
          filter: { item: 'apples' },
          projection: { _id: 0, quantity: 1 },
        }),
      )
      await check(box, [{ quantity: 9 }])
      await box.delete()
      box = await c.sdk.sandbox({ template: 'mongodb' })
      await check(box, seed)
    })
  },
  10 * MINUTE_MS,
)
