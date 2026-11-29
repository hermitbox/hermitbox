// SPDX-License-Identifier: AGPL-3.0-only
/** The rendered service supervisors keep the fork's service up until a shell-launched app drains. */
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { withPostgres } from '../../templates/stacks/services/postgres.ts'
import { withRedis } from '../../templates/stacks/services/redis.ts'

for (const service of ['postgres', 'redis'] as const) {
  test(`the ${service} supervisor drains the shell's descendants before stopping the service`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'hermitbox-app-drain-'))
    const base = {
      name: 'fixture',
      env: {},
      files: {},
      run: [],
      start: 'node app.cjs\nprintf done > after-app',
    }
    const plan = service === 'postgres' ? withPostgres(base) : withRedis(base)
    try {
      for (const [path, source] of Object.entries(plan.files)) {
        await writeFile(join(root, basename(path)), source)
      }
      await writeFile(
        join(root, 'service-user.cjs'),
        'exports.serviceUser = () => ({})',
      )
      if (service === 'postgres') {
        const bin = join(root, 'postgres/bin')
        await mkdir(bin, { recursive: true })
        await writeFile(
          join(bin, 'initdb'),
          '#!/bin/sh\ntouch "$2/PG_VERSION"\n',
          { mode: 0o755 },
        )
        await writeFile(
          join(bin, 'pg_ctl'),
          '#!/bin/sh\ncase "$*" in *" start") touch service.ready;; *" stop") rm service.ready;; *) exit 1;; esac\n',
          { mode: 0o755 },
        )
      } else {
        const bin = join(root, 'redis/usr/bin')
        await mkdir(bin, { recursive: true })
        await writeFile(
          join(bin, 'redis-server'),
          [
            '#!/usr/bin/env node',
            "const fs = require('node:fs')",
            "process.on('SIGTERM', () => { fs.unlinkSync('service.ready'); process.exit(0) })",
            "fs.writeFileSync('service.ready', String(process.pid))",
            'setInterval(() => {}, 1000)',
          ].join('\n'),
          { mode: 0o755 },
        )
        await writeFile(
          join(bin, 'redis-cli'),
          '#!/bin/sh\ntest -f service.ready && printf "process_id:%s\\n" "$(cat service.ready)"\n',
          { mode: 0o755 },
        )
      }
      await writeFile(
        join(root, 'app.cjs'),
        [
          "const fs = require('node:fs')",
          "process.on('SIGTERM', () => setTimeout(() => {",
          "  fs.writeFileSync('app-drained', fs.existsSync('service.ready') ? 'available' : 'stopped')",
          '  process.exit(0)',
          '}, 150))',
          "console.log('ready')",
          'setTimeout(() => process.exit(1), 3000)',
        ].join('\n'),
      )
      const script = service === 'postgres' ? 'start.cjs' : 'start-redis.cjs'
      const runner = Bun.spawn(['node', script, 'sh', 'app.sh'], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const output = runner.stdout.getReader()
      try {
        expect(new TextDecoder().decode((await output.read()).value)).toContain(
          'ready',
        )
        runner.kill('SIGTERM')
        const status = await runner.exited
        expect(await readFile(join(root, 'app-drained'), 'utf8')).toBe(
          'available',
        )
        expect(status).toBe(0)
        expect(await Bun.file(join(root, 'service.ready')).exists()).toBe(false)
      } finally {
        runner.kill()
        output.releaseLock()
      }
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })
}
