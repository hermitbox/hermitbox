// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

test(
  'desktop input saves a native note and both project previews reflect file edits',
  async () => {
    const plan = builtinTemplate('desktop')
    if (!plan?.from) throw new Error('Missing desktop project')
    await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
      const desktop = await c.sdk.sandbox({ template: 'desktop' })
      if (!desktop.previewUrl) throw new Error('Missing desktop note preview')
      const views = [
        desktop.previewUrl,
        new URL(`/sandboxes/${desktop.id}/ports/8000/`, c.origin).href,
      ]
      async function check(text: string) {
        for (const view of views) {
          const response = await c.app(view)
          expect(response.status).toBe(StatusCodes.OK)
          expect(await response.text()).toBe(text)
        }
      }
      await check(await desktop.read('notes.txt'))
      const session = await desktop.desktop()
      // The desktop URL names the public domain; the fixture edge serves it locally.
      expect((await c.app(session.url)).status).toBe(StatusCodes.OK)
      expect([...(await desktop.desktop.screenshot()).subarray(0, 8)]).toEqual([
        137, 80, 78, 71, 13, 10, 26, 10,
      ])
      await desktop.desktop.click(140, 140)
      await desktop.desktop.key('ctrl+a')
      await desktop.desktop.type('Edited in the native desktop')
      await desktop.desktop.key('ctrl+s')
      await until(
        'native desktop saves the project note',
        async () =>
          (await desktop.read('notes.txt')) === 'Edited in the native desktop',
      )
      await check('Edited in the native desktop')
      await desktop.write('notes.txt', 'Edited through the sandbox file API')
      await check('Edited through the sandbox file API')
    })
  },
  10 * MINUTE_MS,
)
