// SPDX-License-Identifier: AGPL-3.0-only
/** A spec's process keeps answering after a cold wake, a restart and a fork: the agent starts it
 * on every boot from the spec, never from the sandbox's memory. Wasm runs none and refuses it. */
import { expect, test } from 'bun:test'
import type { Sandbox } from '../../sdk/typescript/src/index.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { agentDeployment } from './agent-context.ts'
import { ready } from './deployment.ts'
import { deploymentDiagnostics } from './diagnostics.ts'
import { webCommand } from './tier-fixture.ts'
import { until } from './waits.ts'

const tier = process.env.HERMITBOX_TEST_TIER ?? 'container'
const processes = [{ name: 'web', command: webCommand() }]

/** What the process serves, read from inside the sandbox. */
function query(box: Sandbox) {
  const fetchPage = ['wasm', 'process'].includes(tier)
    ? `node -e "fetch('http://127.0.0.1:3000/').then(r=>r.text()).then(t=>process.stdout.write(t))"`
    : 'wget -qO- http://127.0.0.1:3000/index.html'
  return until('the spec process answers', async () => {
    const result = await box.run(fetchPage).catch(() => null)
    return result?.stdout === 'served' ? result.stdout : undefined
  })
}

test.skipIf(!ready || tier === 'wasm')(
  'a spec process answers after a cold wake, a restart and a fork',
  async () => {
    const c = await agentDeployment()
    const made: Sandbox[] = []
    let stage = 'make'
    try {
      let box = await c.sandbox({
        image: 'alpine:hermitbox-tls',
        resources: { memoryMb: 256 },
        processes,
      })
      made.push(box)
      await box.write('index.html', 'served')
      expect(await query(box)).toBe('served')
      stage = 'cold wake'
      await box.rest()
      box = await c.sdk.sandbox(box.id)
      expect(await query(box)).toBe('served')
      stage = 'restart'
      await box.stop()
      await box.start()
      expect(await query(box)).toBe('served')
      stage = 'fork'
      const fork = await (await box.snapshot()).fork()
      made.push(fork)
      expect(await query(fork)).toBe('served')
    } catch (error) {
      console.error('Processes acceptance stage', stage)
      deploymentDiagnostics(c.d)
      throw error
    } finally {
      await Promise.allSettled(made.map((box) => box.delete()))
      await c.close()
    }
  },
  4 * MINUTE_MS,
)

test.skipIf(!ready || tier !== 'wasm')(
  'wasm refuses a spec process by name',
  async () => {
    const c = await agentDeployment()
    try {
      await expect(c.sandbox({ processes })).rejects.toThrow('processes')
    } finally {
      await c.close()
    }
  },
  MINUTE_MS,
)
