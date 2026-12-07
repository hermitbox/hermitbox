// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `hermitbox sandbox terminal` with no ID makes a sandbox instead of printing its usage. */
import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newTerminalLine } from '../src/sandbox.ts'

test('terminal with no ID asks the API for a new sandbox', async () => {
  const asked: string[] = []
  // The API refuses, so the CLI stops before any terminal; what matters is what it asked.
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      asked.push(`${request.method} ${new URL(request.url).pathname}`)
      return Response.json(
        { error: { code: 'unavailable', message: 'no host in this test' } },
        { status: 503 },
      )
    },
  })
  try {
    const home = mkdtempSync(join(tmpdir(), 'hbx-terminal-'))
    const cli = Bun.spawn(
      [process.execPath, 'cli/src/main.ts', 'sandbox', 'terminal'],
      {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: home,
          HERMITBOX_API_URL: `http://127.0.0.1:${server.port}`,
          HERMITBOX_API_KEY: 'test-key',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const err = await new Response(cli.stderr).text()
    expect(await cli.exited).not.toBe(0)
    expect(err).not.toContain('Usage:')
    expect(asked).toContain('POST /v1/sandboxes')
  } finally {
    server.stop(true)
  }
})

test('the line before the terminal names the sandbox and how to open it again', () => {
  expect(newTerminalLine('sb_1')).toBe(
    'Made sandbox sb_1. Open its terminal again with: hermitbox sandbox terminal sb_1',
  )
})
