// SPDX-License-Identifier: AGPL-3.0-only
/** The repository CLI should follow project resource defaults unless the caller selects units. */
import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('repository import requests resource guarantees only for explicit units', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hermitbox-import-units-'))
  const requests: Record<string, unknown>[] = []
  const api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (
        request.method === 'POST' &&
        new URL(request.url).pathname === '/v1/sandboxes'
      )
        requests.push((await request.json()) as Record<string, unknown>)
      return Response.json(
        { error: { code: 'no_room', message: 'fixture end' } },
        { status: 409 },
      )
    },
  })
  try {
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ scripts: { start: 'node app.js' } }),
    )
    const git = (args: string[]) => execFileSync('git', ['-C', root, ...args])
    git(['init', '-q'])
    git(['add', 'package.json'])
    git([
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=Example',
      '-c',
      'user.email=example@invalid.test',
      'commit',
      '-qm',
      'Import fixture',
    ])
    for (const args of [[], ['--units', '2']]) {
      const child = Bun.spawn(
        [
          process.execPath,
          'cli/src/main.ts',
          'template',
          'from',
          root,
          ...args,
        ],
        {
          env: {
            ...process.env,
            HERMITBOX_API_URL: api.url.href,
            HERMITBOX_API_KEY: 'fixture',
          },
          stderr: 'ignore',
          stdout: 'ignore',
        },
      )
      expect(await child.exited).toBe(1)
    }
    expect(requests).toHaveLength(2)
    expect(requests[0]).not.toHaveProperty('units')
    expect(requests[1]?.units).toBe(2)
  } finally {
    await api.stop()
    await rm(root, { recursive: true, force: true })
  }
})
