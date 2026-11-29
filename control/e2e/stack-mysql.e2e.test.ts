// SPDX-License-Identifier: AGPL-3.0-only
/** Each fork serves the project query against its own persisted MySQL inventory. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import type { Sandbox } from '../../sdk/typescript/src/index.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'

test(
  'MySQL previews apply editable SQL to real fork-local data',
  async () => {
    const plan = builtinTemplate('mysql')
    if (!plan?.from || !plan.preview) throw new Error('Missing MySQL project')
    await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
      async function check(sandbox: Sandbox, rows: unknown[][]) {
        if (!sandbox.previewUrl) throw new Error('Missing MySQL preview')
        const alias = new URL(`/sandboxes/${sandbox.id}/ports/8000/`, c.origin)
        for (const url of [sandbox.previewUrl, alias.href]) {
          const response = await c.app(url)
          expect(response.status).toBe(StatusCodes.OK)
          expect((await response.json()).rows).toEqual(rows)
        }
      }
      let box = await c.sdk.sandbox({ template: 'mysql' })
      const seed = [
        ['apples', 3],
        ['pears', 5],
      ]
      await check(box, seed)
      const update = await box.run([
        'mysql',
        '--no-defaults',
        '--protocol=SOCKET',
        '--socket=.hermitbox/mysql/server.sock',
        '-uroot',
        'hermitbox',
        '-e',
        "UPDATE inventory SET quantity=9 WHERE item='apples'",
      ])
      expect(update.code).toBe(0)
      await box.write(
        'query.sql',
        "SELECT quantity FROM inventory WHERE item='apples'",
      )
      await check(box, [[9]])
      await box.delete()
      box = await c.sdk.sandbox({ template: 'mysql' })
      await check(box, seed)
    })
  },
  10 * MINUTE_MS,
)
