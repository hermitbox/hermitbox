// SPDX-License-Identifier: AGPL-3.0-only
/** Non-Node projects start with fork-private services, ready before the public SDK returns. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import type { Sandbox } from '../../sdk/typescript/src/index.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'

const pairings = [
  { template: 'python', service: 'postgres', port: 8000 },
  { template: 'go', service: 'redis', port: 3000 },
] as const

for (const { template, service, port } of pairings) {
  test(
    `a ${template} fork can query its ${service} service and a second fork starts clean`,
    async () => {
      await withStackDeployment(
        { allowedImages: defaultAllowedImages(false) },
        async (c) => {
          const options = { template, services: [service] }
          const client =
            service === 'postgres'
              ? 'exec .hermitbox/services/postgres/bin/psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -tAc "$1"'
              : 'exec .hermitbox/services/redis-cli -u "$REDIS_URL" --raw "$@"'
          async function query(sandbox: Sandbox, ...args: string[]) {
            const result = await sandbox.run([
              'sh',
              '-ec',
              client,
              'service',
              ...args,
            ])
            expect(result.code).toBe(0)
            return result.stdout.trim()
          }
          let box = await c.sdk.sandbox(options)
          if (!box.previewUrl) throw new Error('Missing project preview')
          const alias = new URL(`/sandboxes/${box.id}/ports/${port}/`, c.origin)
          for (const url of [box.previewUrl, alias.href]) {
            expect((await c.app(url)).status).toBe(StatusCodes.OK)
          }
          if (service === 'postgres') {
            await query(
              box,
              "CREATE TABLE fork_value (v text); INSERT INTO fork_value VALUES ('saved')",
            )
            expect(await query(box, 'SELECT v FROM fork_value')).toBe('saved')
          } else {
            expect(await query(box, 'SET', 'fork_value', 'saved')).toBe('OK')
            expect(await query(box, 'GET', 'fork_value')).toBe('saved')
          }
          await box.delete()
          box = await c.sdk.sandbox(options)
          const empty =
            service === 'postgres'
              ? await query(
                  box,
                  "SELECT to_regclass('public.fork_value') IS NULL",
                )
              : await query(box, 'EXISTS', 'fork_value')
          expect(empty).toBe(service === 'postgres' ? 't' : '0')
        },
      )
    },
    10 * MINUTE_MS,
  )
}
