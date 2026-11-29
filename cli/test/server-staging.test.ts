// SPDX-License-Identifier: AGPL-3.0-only
/** Interrupt server release staging mid-download and check it removes its own directory, and only that. */
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`server staging cleans its directory on ${signal}`, async () => {
    const parent = mkdtempSync(join(tmpdir(), 'hermitbox-server-interruption-'))
    mkdirSync(join(parent, 'hermitbox-release-other-install'))
    const requested = Promise.withResolvers<void>()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        requested.resolve()
        return new Response(new ReadableStream({}))
      },
    })
    const module = fileURLToPath(
      new URL('../src/up-assets.ts', import.meta.url),
    )
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        `const {withServerRelease} = await import(process.argv[1]); await withServerRelease(undefined, process.argv[2], () => Promise.resolve())`,
        module,
        parent,
      ],
      {
        env: { ...process.env, HERMITBOX_RELEASE_BASE_URL: server.url.origin },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    try {
      await Promise.race([
        requested.promise,
        child.exited.then(() => {
          throw new Error('Installer exited before staging')
        }),
      ])
      expect(readdirSync(parent)).toHaveLength(2)
      child.kill(signal)
      await child.exited
      expect(child.signalCode).toBe(signal)
      expect(readdirSync(parent)).toEqual(['hermitbox-release-other-install'])
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
      await child.exited
      server.stop(true)
      rmSync(parent, { recursive: true, force: true })
    }
  })
}
