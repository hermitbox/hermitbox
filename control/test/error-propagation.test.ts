// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Focused unit tests for non-swallowed database, quota, and lookup errors in control; not a Postgres integration suite. */

import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import type { Db } from '../src/database.ts'
import { EdgeService } from '../src/edge-service.ts'
import type { ProjectAdmission } from '../src/project-admission.ts'
import { Projects } from '../src/projects.ts'
import { SandboxError, type Sandboxes } from '../src/sandboxes.ts'
import { Webhooks } from '../src/webhooks.ts'

test('Webhooks.tick propagates database failure after a 2xx delivery instead of marking network_failed', async () => {
  const calls: string[] = []
  const db = {
    execute: async (query: { queryChunks?: unknown[] }) => {
      const rendered = JSON.stringify(query)
      calls.push(rendered)
      if (rendered.includes('WITH due AS'))
        return {
          rows: [
            {
              id: 'delivery-1',
              webhook: 'hook-1',
              url: 'https://example.test/hook',
              payload: '{"event":"created"}',
              attempts: 1,
            },
          ],
        }
      if (rendered.includes('delivered_at=now()'))
        throw new Error('db write lost')
      throw new Error('unexpected fallback update after 2xx')
    },
  } as unknown as Db
  const hooks = new Webhooks(
    db,
    'test-webhook-seal-key',
    ['example.test'],
    async () => StatusCodes.OK,
  )
  await expect(hooks.tick()).rejects.toThrow('db write lost')
  expect(calls).toHaveLength(2)
})

test('Projects.upkeep propagates unexpected errors instead of freezing a project', async () => {
  let frozen = false
  const limits = {} as Record<string, number | undefined>
  Object.defineProperty(limits, 'maxUnits', {
    enumerable: true,
    get() {
      throw new Error('unexpected limit inspection error')
    },
  })
  const db = { execute: async () => ({ rows: [] }) } as unknown as Db
  const projects = new Projects(
    { db, defaults: {} } as unknown as ProjectAdmission,
    {} as Sandboxes,
  )
  projects.list = (async () => [
    {
      id: 'project-1',
      limits,
      usage: {
        units: 0,
        running: 0,
        sandboxes: 0,
        snapshots: 0,
        snapshotBytes: 0,
        egressPorts: 0,
      },
    },
  ]) as unknown as Projects['list']
  projects.freeze = (async () => {
    frozen = true
    return {}
  }) as unknown as Projects['freeze']
  await expect(projects.upkeep()).rejects.toThrow(
    'unexpected limit inspection error',
  )
  expect(frozen).toBe(false)
})

test('EdgeService swallows only missing or gone sandboxes on session and idle notifications', async () => {
  for (const code of ['not_found', 'gone'] as const) {
    const service = new EdgeService(
      {} as Db,
      {
        record: async () => {
          throw new SandboxError(code, code)
        },
      } as unknown as Sandboxes,
      'sandboxes.test',
    )
    await expect(
      service.session('edge-1', {
        id: 'sess-1',
        sandbox: 'box-1',
        epoch: 1,
        event: 'connect',
      }),
    ).resolves.toBeUndefined()
    await expect(service.idle('box-1')).resolves.toBeUndefined()
  }
  const failing = new EdgeService(
    {} as Db,
    {
      record: async () => {
        throw new Error('postgres connection lost')
      },
    } as unknown as Sandboxes,
    'sandboxes.test',
  )
  await expect(
    failing.session('edge-1', {
      id: 'sess-1',
      sandbox: 'box-1',
      epoch: 1,
      event: 'connect',
    }),
  ).rejects.toThrow('postgres connection lost')
  await expect(failing.idle('box-1')).rejects.toThrow(
    'postgres connection lost',
  )
})
