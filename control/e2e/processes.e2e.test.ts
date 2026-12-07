// SPDX-License-Identifier: AGPL-3.0-only
/** A spec's process keeps answering after a cold wake, a restart and a fork, on the container and
 * process tiers: the agent starts it on every boot from the spec, and its file lives in the
 * sandbox's storage. Wasm's refusal is control's (`isolation-order.test.ts`). */
import { expect, test } from 'bun:test'
import type { Sandbox } from '../../sdk/typescript/src/index.ts'
import { MINUTE_MS } from '../src/durations.ts'
import type { Isolation } from '../src/isolation.ts'
import { agentDeployment } from './agent-context.ts'
import { ready } from './deployment.ts'
import { deploymentDiagnostics } from './diagnostics.ts'
import { until } from './waits.ts'

/** A process that waits, quietly, for its file in the sandbox's storage and then serves it, as the
 * database bridge does: it starts on the first boot before anything is written, in the storage
 * directory, so its paths are relative on every tier. */
function serving(tier: Isolation) {
  const command =
    tier === 'process'
      ? [
          'node',
          '-e',
          "require('node:http').createServer((req,res)=>res.end(require('node:fs').readFileSync('index.html'))).listen(3000,'0.0.0.0')",
        ]
      : ['httpd', '-f', '-p', '3000', '-h', '.']
  return [
    {
      name: 'web',
      command: [
        'sh',
        '-c',
        'while [ ! -f index.html ]; do sleep 1; done; exec "$@"',
        'web',
        ...command,
      ],
    },
  ]
}

/** What the process serves, read from inside the sandbox. */
function query(box: Sandbox, tier: Isolation) {
  const fetchPage =
    tier === 'process'
      ? `node -e "fetch('http://127.0.0.1:3000/').then(r=>r.text()).then(t=>process.stdout.write(t))"`
      : 'wget -qO- http://127.0.0.1:3000/index.html'
  return until('the spec process answers', async () => {
    const result = await box.run(fetchPage).catch(() => null)
    return result?.stdout === 'served' ? result.stdout : undefined
  })
}

for (const tier of ['container', 'process'] as const)
  test.skipIf(!ready)(
    `a ${tier} spec process answers after a cold wake, a restart and a fork`,
    async () => {
      const c = await agentDeployment(tier)
      const made: Sandbox[] = []
      let stage = 'make'
      try {
        let box = await c.sandbox({
          image: 'alpine:hermitbox-tls',
          resources: { memoryMb: 256 },
          processes: serving(tier),
        })
        made.push(box)
        await box.write('index.html', 'served')
        expect(await query(box, tier)).toBe('served')
        stage = 'cold wake'
        await box.rest()
        box = await c.sdk.sandbox(box.id)
        expect(await query(box, tier)).toBe('served')
        stage = 'restart'
        await box.stop()
        await box.start()
        expect(await query(box, tier)).toBe('served')
        stage = 'fork'
        const fork = await (await box.snapshot()).fork()
        made.push(fork)
        expect(await query(fork, tier)).toBe('served')
      } catch (error) {
        console.error(`Processes acceptance stage (${tier})`, stage)
        deploymentDiagnostics(c.d)
        throw error
      } finally {
        await Promise.allSettled(made.map((box) => box.delete()))
        await c.close()
      }
    },
    4 * MINUTE_MS,
  )
