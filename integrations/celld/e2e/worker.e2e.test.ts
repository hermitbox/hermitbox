// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/** Execute the proposal Worker on the pinned public celld binary, exercising a real hermitbox sandbox's HTTP and sleep/wake. */
import { expect, test } from 'bun:test'
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Hermitbox } from 'hermitbox'
import { deployment, ready } from '../../../control/e2e/deployment.ts'
import { deploymentDiagnostics } from '../../../control/e2e/diagnostics.ts'
import { freePort, until } from '../../../control/e2e/waits.ts'
import { MINUTE_MS, MINUTE_S } from '../../../control/src/durations.ts'
import { containerBridge } from '../src/index.ts'

test.skipIf(!ready || !process.env.CELLD_BIN)(
  'celld Worker starts, uses, sleeps and wakes a hermitbox container',
  async () => {
    const d = await deployment(),
      dir = mkdtempSync(`${tmpdir()}/hermitbox-celld-`),
      port = await freePort()
    const client = new Hermitbox({
        url: d.control.apiUrl,
        key: d.credential.key,
      }),
      token = crypto.randomUUID()
    const bridge = containerBridge(client, {
      token,
      image: 'alpine:hermitbox-tls',
      port: 8080,
      idle: 60,
      spec: {
        resources: { memoryMb: 128 },
        entrypoint: [
          'sh',
          '-c',
          'echo celld-on-hermitbox > /data/index.html; httpd -f -p 8080 -h /data',
        ],
      },
    })
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 4 * MINUTE_S,
      fetch: bridge.fetch,
    })
    cpSync(new URL('../prototype/', import.meta.url), dir, { recursive: true })
    writeFileSync(
      `${dir}/.dev.vars`,
      `HERMITBOX_BRIDGE_URL=http://127.0.0.1:${server.port}\nHERMITBOX_BRIDGE_TOKEN=${token}\n`,
      { mode: 0o600 },
    )
    const child = Bun.spawn(
      [
        process.env.CELLD_BIN ?? 'celld',
        'dev',
        '--port',
        String(port),
        '--logs',
      ],
      {
        cwd: dir,
        stdout: 'inherit',
        stderr: 'inherit',
      },
    )
    const url = `http://127.0.0.1:${port}`
    try {
      await until(
        'celld Worker HTTP',
        async () =>
          (await (await fetch(url)).text()).includes('celld-on-hermitbox'),
        2 * MINUTE_MS,
      )
      const box = (await client.sandboxes())[0]
      if (!box) throw new Error('Worker did not create a sandbox')
      expect((await fetch(`${url}/sleep`)).ok).toBe(true)
      expect((await client.sandbox(box.id, { wake: false })).state).toBe(
        'sleeping',
      )
      expect(await (await fetch(url)).text()).toContain('celld-on-hermitbox')
      expect((await client.sandbox(box.id, { wake: false })).state).toBe(
        'running',
      )
      expect((await fetch(`${url}/delete`)).ok).toBe(true)
    } catch (error) {
      deploymentDiagnostics(d)
      throw error
    } finally {
      child.kill()
      await child.exited
      server.stop(true)
      await d.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  4 * MINUTE_MS,
)
