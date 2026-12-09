// SPDX-License-Identifier: AGPL-3.0-only
/** A remote's record: each version's sandbox is given more time on its own
 * visits. */
import { expect, mock, test } from 'bun:test'
import { MINUTE_MS } from '../../../control/src/durations.ts'
import { DEFAULT_LIMITS } from '../src/limits.ts'

// The Workers runtime's module, standing in for the runtime. Test files in
// one run share it, so it names every export another file's stand-in does
// (integrations/cloudflare's), or that file can't import it.
class Base {
  ctx: unknown
  env: unknown
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx
    this.env = env
  }
}
mock.module('cloudflare:workers', () => ({
  DurableObject: Base,
  WorkerEntrypoint: Base,
}))
const { Remote } = await import('../src/remote.ts')

function remote() {
  const stored = new Map<string, unknown>()
  const storage = {
    get: async (key: string) => structuredClone(stored.get(key)),
    put: async (key: string, value: unknown) => {
      stored.set(key, structuredClone(value))
    },
    setAlarm: async () => undefined,
  }
  return new Remote({ storage } as never, {} as never)
}

const version = (sandbox: string) => ({
  sandbox,
  origin: `https://${sandbox}.edge.test`,
  commit: 'c0ffee',
  stack: 'node',
  ms: 0,
  at: 0,
})

test('a visit to one version leaves another version its own extension', async () => {
  const r = remote()
  const limits = DEFAULT_LIMITS
  await r.open('app', limits, 0)
  await r.confirm((await r.ask()) as string, limits, 0)
  await r.add(version('sbx-1'), limits, 0)
  await r.add(version('sbx-2'), limits, 0)
  const later = 11 * MINUTE_MS
  const first = await r.visit(1, limits, undefined, later)
  expect(first?.extendS).toBeGreaterThan(0)
  const second = await r.visit(2, limits, undefined, later + 1)
  expect(second?.extendS).toBeGreaterThan(0)
  // A burst of visits to the same version asks Hermitbox once.
  const again = await r.visit(2, limits, undefined, later + 2)
  expect(again?.extendS).toBe(0)
})
