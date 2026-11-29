// SPDX-License-Identifier: AGPL-3.0-only
/** Restart the actual embedded PostgreSQL service on a private Unix socket. */
import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const config = Bun.which('pg_config')
const bin =
  config && Bun.spawnSync([config, '--bindir']).stdout.toString().trim()

test.skipIf(
  process.getuid?.() === 0 || !bin || !existsSync(join(bin, 'initdb')),
)(
  'embedded PostgreSQL reopens its existing database without a duplicate creation error',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'hermitbox-pg-'))
    const store = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(null),
    })
    try {
      const bundle = join(root, 'bundle')
      mkdirSync(join(bundle, 'postgres'), { recursive: true })
      symlinkSync(bin as string, join(bundle, 'postgres/bin'))
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HERMITBOX_BUNDLE_DIR: bundle,
        S3_ENDPOINT: store.url.origin,
      }
      for (const key of [
        'DATABASE_URL',
        'HERMITBOX_LOCAL_PRESET',
        'HERMITBOX_LOCAL_CONFIG_DIR',
      ])
        delete env[key]
      const child = Bun.spawn(
        [
          process.execPath,
          fileURLToPath(
            new URL('./fixtures/restart-embedded-postgres.ts', import.meta.url),
          ),
          root,
        ],
        { env, stdout: 'ignore', stderr: 'pipe' },
      )
      const [exit, diagnostics] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ])
      expect(exit, diagnostics).toBe(0)
      const log = readFileSync(join(root, 'private/postgres.log'), 'utf8')
      expect(
        log.includes('database "hermitbox" already exists'),
        'repeated database creation',
      ).toBe(false)
    } finally {
      store.stop(true)
      rmSync(root, { recursive: true, force: true })
    }
  },
  60_000,
)
