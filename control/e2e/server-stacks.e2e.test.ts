// SPDX-License-Identifier: AGPL-3.0-only
/** Standalone database templates run real private services, and their samples reflect project edits. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

const sources: Record<string, string> = {
  node: 'store.mjs',
  bun: 'app.ts',
  deno: 'app.ts',
  go: 'main.go',
  ruby: 'message.rb',
  php: 'public/index.php',
  java: 'Main.java',
  dotnet: 'Program.cs',
  aspnet: 'Program.cs',
}
for (const name of [...Object.keys(sources), 'postgres', 'redis']) {
  test(
    `${name} starts and its HTTP view reflects the changed project`,
    async () => {
      await withStackDeployment(
        { allowedImages: defaultAllowedImages(false) },
        async (c) => {
          const box = await c.sdk.sandbox({ template: name })
          const url = box.previewUrl
          if (!url) throw new Error('Missing project preview')
          const port = builtinTemplate(name)?.preview?.port
          if (!port) throw new Error('Missing preview port')
          const urls = [
            url,
            new URL(`/sandboxes/${box.id}/ports/${port}/`, c.origin).href,
          ]
          for (const address of urls) {
            const initial = await c.app(address)
            expect(initial.status).toBe(StatusCodes.OK)
            expect(await initial.json()).toEqual({ message: 'Ready to edit' })
          }
          const file = sources[name]
          if (file) {
            await box.write(
              file,
              (await box.read(file)).replace(
                'Ready to edit',
                'Changed project',
              ),
            )
          } else {
            const args =
              name === 'postgres'
                ? [
                    'sh',
                    '-ec',
                    `exec .hermitbox/services/postgres/bin/psql "$DATABASE_URL" -Xqc "UPDATE messages SET body='Changed project' WHERE id=1"`,
                  ]
                : [
                    '.hermitbox/services/redis-cli',
                    'SET',
                    'message',
                    'Changed project',
                  ]
            expect((await box.run(args)).code).toBe(0)
          }
          // A compiled stack (dotnet watch, go, java) rebuilds and restarts before it serves the
          // edit, which on a two-vCPU runner can take longer than the default wait.
          for (const address of urls) {
            await until(
              'project preview reflects edit',
              async () => {
                const response = await c.app(address)
                return (
                  response.ok &&
                  (await response.json()).message === 'Changed project'
                )
              },
              2 * MINUTE_MS,
            )
          }
        },
      )
    },
    10 * MINUTE_MS,
  )
}
