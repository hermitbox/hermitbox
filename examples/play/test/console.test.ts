// SPDX-License-Identifier: Apache-2.0
/** What the console reports about a sandbox, the tiers a visitor may name, and the command. */

import { expect, describe as group, test } from 'bun:test'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import {
  entrypoint,
  environment,
  FUNCTIONS,
  OSC_VERB,
  SHELL_FILE,
} from '../src/command.ts'
import type { SandboxView } from '../src/hermitbox.ts'
import { describe, readIsolation, wholeCpus } from '../src/session.ts'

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

group('the hermitbox command', () => {
  test('the functions print their arguments in the escape the page listens for', async () => {
    const run = Bun.spawn(
      ['sh', '-c', `${FUNCTIONS}\nhb fork --isolation gvisor`],
      {
        stdout: 'pipe',
      },
    )
    const printed = await new Response(run.stdout).text()
    expect(await run.exited).toBe(0)
    expect(printed).toBe(`\x1b]${OSC_VERB};fork --isolation gvisor\x07`)
  })

  test('are written before the SDK keep-alive, which runs unchanged, and named by ENV', () => {
    const [shell, flag, script] = entrypoint()
    expect([shell, flag]).toEqual([...SDK_DEFAULTS.entrypoint.slice(0, 2)])
    expect(script?.endsWith(`; ${SDK_DEFAULTS.entrypoint[2]}`)).toBe(true)
    expect(script).toContain(`> ${SHELL_FILE}`)
    expect(SHELL_FILE.startsWith('/tmp/')).toBe(true)
    expect(environment()).toEqual({ ENV: SHELL_FILE })
  })
})

group('vm forks', () => {
  test('ask for whole vCPUs, rounded up from the playground share', () => {
    expect(wholeCpus({ cpuMillis: 250, memoryMb: 256 })).toEqual({
      cpuMillis: SDK_DEFAULTS.vmCpuMillis,
      memoryMb: 256,
    })
    expect(wholeCpus({ cpuMillis: 1500, memoryMb: 256 })?.cpuMillis).toBe(
      2 * SDK_DEFAULTS.vmCpuMillis,
    )
  })
})
