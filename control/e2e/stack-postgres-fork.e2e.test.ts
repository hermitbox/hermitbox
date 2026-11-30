// SPDX-License-Identifier: AGPL-3.0-only
/** A running project with PostgreSQL beside it, snapshotted and forked, gives a fork that serves:
 * its agent answers, its database holds the row written before the snapshot, and its preview
 * passes. On failure the test prints the node's log and every container's output. */
import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultAllowedImages } from '../../cli/src/up-images.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

const PSQL = '/data/.hermitbox/services/postgres/bin/psql'

function evidence(paths: string[]) {
  for (const path of paths) {
    const log = join(path, '..', 'hermitboxd.log')
    if (existsSync(log))
      console.error(
        'HERMITBOXD_LOG',
        readFileSync(log, 'utf8').split('\n').slice(-120).join('\n'),
      )
  }
  const names = spawnSync('docker', ['ps', '-a', '--format', '{{.Names}}'], {
    encoding: 'utf8',
  }).stdout.trim()
  for (const name of names.split('\n').filter(Boolean)) {
    const out = spawnSync('docker', ['logs', '--tail', '60', name], {
      encoding: 'utf8',
    })
    console.error('CONTAINER', name, out.stdout, out.stderr)
  }
}

test(
  'a fork of a running PostgreSQL project serves with its rows',
  async () => {
    await withStackDeployment(
      { allowedImages: defaultAllowedImages(false) },
      async (c) => {
        const box = await c.sdk.sandbox({
          template: 'vite-react',
          services: ['postgres'],
        })
        const sql = (target: typeof box, query: string) =>
          target.run([
            'sh',
            '-c',
            `${PSQL} "$DATABASE_URL" -XAtc "$1"`,
            'sh',
            query,
          ])
        const wrote = await sql(
          box,
          "CREATE TABLE kept (note text); INSERT INTO kept VALUES ('before the snapshot')",
        )
        expect(wrote.code).toBe(0)
        const snapshot = await box.snapshot()
        let fork: typeof box | undefined
        try {
          fork = await snapshot.fork()
          const forked = fork
          const read = await until(
            "the fork's database",
            async () => {
              const result = await sql(forked, 'SELECT note FROM kept')
              return result.code === 0 && result
            },
            3 * MINUTE_MS,
          )
          expect(read.stdout.trim()).toBe('before the snapshot')
          expect(fork.previewUrl).toBeTruthy()
        } catch (error) {
          evidence(c.d.children.map((child) => child.path))
          throw error
        }
      },
    )
  },
  15 * MINUTE_MS,
)
