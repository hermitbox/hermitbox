// SPDX-License-Identifier: Apache-2.0
/** What the console reports about a sandbox, and the tiers a visitor may name. */

import { expect, describe as group, test } from 'bun:test'
import type { SandboxView } from '../src/hermitbox.ts'
import { describe, readIsolation } from '../src/session.ts'

group('sandbox description', () => {
  test('lists the guarantees given, the engine and the units', () => {
    const view = {
      id: 'sbx',
      isolation: 'container',
      backend: { engine: 'docker', rootless: false },
      guarantees: {
        'memory-limit': true,
        'own-kernel': false,
        'cpu-limit': true,
      },
      node: 'hermitbox-play',
      units: 1,
    } as unknown as SandboxView
    expect(describe(view)).toEqual({
      isolation: 'container',
      engine: 'docker',
      rootless: false,
      guarantees: ['memory-limit', 'cpu-limit'],
      node: 'hermitbox-play',
      units: 1,
    })
  })
})

group('isolation names', () => {
  test('a tier is passed on, none means the host chooses', () => {
    expect(readIsolation('gvisor')).toBe('gvisor')
    expect(readIsolation(undefined)).toBeUndefined()
    expect(readIsolation('')).toBeUndefined()
  })

  test('anything else is refused by name', () => {
    expect(() => readIsolation('docker')).toThrow(
      'No isolation tier called docker',
    )
  })
})
