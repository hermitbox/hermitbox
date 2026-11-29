// SPDX-License-Identifier: AGPL-3.0-only
/** Execute the real composite shell to check empty image selects the install's default tier. */
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('the Action omits an empty image and preserves an explicit image', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hermitbox-action-image-'))
  try {
    const cli = join(directory, 'hermitbox')
    const source =
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$HERMITBOX_ACTION_ARGS"\nprintf "hello\\n"\n'
    writeFileSync(cli, source, { mode: 0o755 })
    writeFileSync(
      join(directory, 'SHA256SUMS'),
      `${createHash('sha256').update(source).digest('hex')}  hermitbox\n`,
    )
    const action = Bun.YAML.parse(
      readFileSync('action/action.yml', 'utf8'),
    ) as {
      runs: { steps: Array<{ run: string }> }
    }
    for (const image of ['', 'alpine:3.22']) {
      const args = join(directory, 'args')
      const child = Bun.spawn(
        ['bash', '-c', action.runs.steps[0]?.run ?? 'exit 1'],
        {
          env: {
            ...process.env,
            HERMITBOX_API_URL: 'http://127.0.0.1:8080',
            HERMITBOX_API_KEY: 'test-key',
            HERMITBOX_IMAGE: image,
            HERMITBOX_COMMAND: 'echo hello',
            HERMITBOX_SNAPSHOT: 'false',
            HERMITBOX_FROM_SNAPSHOT: '',
            HERMITBOX_ACTION_REF: '',
            HERMITBOX_ACTION_CLI: cli,
            HERMITBOX_ACTION_ARGS: args,
            RUNNER_TEMP: directory,
          },
          stdout: 'ignore',
          stderr: 'pipe',
        },
      )
      const errors = await new Response(child.stderr).text()
      expect(await child.exited, errors).toBe(0)
      expect(readFileSync(args, 'utf8').trim().split('\n')).toEqual([
        'run',
        ...(image ? ['--image', image] : []),
        '--',
        'sh',
        '-c',
        'echo hello',
      ])
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
