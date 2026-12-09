// SPDX-License-Identifier: AGPL-3.0-only
/** The compiled binary starts its modules in bundle order, which can differ from a run from
 * source: it must start and answer `--version` the way the release image checks it. */
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('the compiled CLI starts and prints its version', () => {
  const root = mkdtempSync(join(tmpdir(), 'hermitbox compiled '))
  try {
    const binary = join(root, 'hermitbox')
    const built = Bun.spawnSync([
      process.execPath,
      'build',
      '--compile',
      new URL('../src/main.ts', import.meta.url).pathname,
      '--outfile',
      binary,
    ])
    expect(built.exitCode, built.stderr.toString()).toBe(0)
    const run = Bun.spawnSync([binary, '--version'], { stdin: 'ignore' })
    expect(run.stderr.toString()).toBe('')
    expect(run.exitCode).toBe(0)
    expect(run.stdout.toString()).toStartWith('hermitbox ')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
