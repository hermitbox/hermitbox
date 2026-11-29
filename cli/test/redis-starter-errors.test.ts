// SPDX-License-Identifier: AGPL-3.0-only
/** The generated Redis client keeps authentication out of arguments and project errors. */
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { builtinTemplate } from '../src/builtin-template.ts'

test('Redis client failures keep the connection password private', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hermitbox-redis-starter-'))
  const password = 'fixture-only-password'
  try {
    const store = builtinTemplate('redis')?.files?.['store.mjs']
    if (!store) throw new Error('Missing Redis store')
    await writeFile(join(dir, 'store.mjs'), store)
    await mkdir(join(dir, '.hermitbox/services'), { recursive: true })
    await writeFile(
      join(dir, '.hermitbox/services/redis-cli'),
      '#!/bin/sh\nprintf "%s\\n" "$@" > args\n[ "$REDISCLI_AUTH" = fixture-only-password ] && touch authenticated\nexit 1\n',
      { mode: 0o700 },
    )
    const run = Bun.spawn(
      [
        'node',
        '--input-type=module',
        '-e',
        "import {initialize} from './store.mjs'; await initialize()",
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          REDIS_URL: `redis://default:${password}@127.0.0.1:6379/0`,
        },
        stderr: 'pipe',
      },
    )
    expect(await run.exited).toBe(1)
    const error = await new Response(run.stderr).text()
    expect(error).not.toContain(password)
    expect(error).toContain('Redis operation failed')
    expect(await readFile(join(dir, 'args'), 'utf8')).not.toContain(password)
    expect(await Bun.file(join(dir, 'authenticated')).exists()).toBe(true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
