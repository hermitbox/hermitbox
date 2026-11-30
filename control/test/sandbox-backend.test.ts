// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Sandbox backend reporting from tier features and observed heartbeat reports against real Postgres. */
import { describe, expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { tierBackend, workloadBackend } from '../src/backend.ts'
import { heartbeat } from '../src/registry.ts'
import { beat, hasDatabase, registryOptions, report } from './nodes.ts'
import { publicContext } from './public-context.ts'

describe('sandbox backend', () => {
  test('derives engine and rootless state only when both are announced', () => {
    expect(
      tierBackend(
        [
          'tier-container',
          'tier-container:engine-podman',
          'tier-container:rootless',
        ],
        'container',
      ),
    ).toEqual({ engine: 'podman', rootless: true })
    expect(
      tierBackend(
        ['tier-vm', 'tier-vm:engine-firecracker', 'tier-vm:rootful'],
        'vm',
      ),
    ).toEqual({ engine: 'firecracker', rootless: false })
    expect(
      tierBackend(
        ['tier-container', 'tier-container:engine-docker'],
        'container',
      ),
    ).toBeUndefined()
    expect(
      tierBackend(['tier-container', 'tier-container:rootless'], 'container'),
    ).toBeUndefined()
    expect(
      workloadBackend(
        [
          'tier-container',
          'tier-container:engine-docker',
          'tier-container:rootful',
        ],
        'container',
        { engine: 'podman', rootless: true },
      ),
    ).toEqual({ engine: 'podman', rootless: true })
  })

  test.skipIf(!hasDatabase)(
    'public sandbox views expose backend from node features and heartbeat reports',
    async () => {
      const ctx = await publicContext(undefined, [
        'tier-container:engine-podman',
        'tier-container:rootless',
        'tier-vm',
        'tier-vm:agent',
        'tier-vm:engine-firecracker',
        'tier-vm:rootful',
      ])
      try {
        const made = await ctx.request('/sandboxes', 'POST', {
          image: 'alpine:3.22',
          start: false,
        })
        expect(made.status).toBe(StatusCodes.CREATED)
        const box = (await made.json()) as {
          id: string
          epoch: number
          backend?: { engine: string; rootless: boolean }
        }
        expect(box.backend).toEqual({ engine: 'podman', rootless: true })

        const vm = await ctx.request('/sandboxes', 'POST', {
          isolation: 'vm',
          image: 'alpine:3.22',
          start: false,
        })
        expect(vm.status).toBe(StatusCodes.CREATED)
        const vmBox = (await vm.json()) as {
          id: string
          epoch: number
          backend?: { engine: string; rootless: boolean }
        }
        expect(vmBox.backend).toEqual({
          engine: 'firecracker',
          rootless: false,
        })

        // A copy's observed heartbeat backend takes precedence over tier defaults.
        await heartbeat(
          ctx.db,
          registryOptions(),
          ctx.node.id,
          ctx.node.sha,
          beat(
            ctx.node,
            'public',
            10,
            [
              report(box.id, box.epoch, {
                state: 'stopped',
                backend: { engine: 'docker', rootless: false },
              }),
            ],
            {
              features: [
                'default-tier-container',
                'tier-container',
                'tier-container:agent',
                'tier-container:engine-podman',
                'tier-container:rootless',
                'files',
                'placement-epochs',
              ],
            },
          ),
        )
        const updated = (await (
          await ctx.request(`/sandboxes/${box.id}`)
        ).json()) as { backend?: { engine: string; rootless: boolean } }
        expect(updated.backend).toEqual({ engine: 'docker', rootless: false })
      } finally {
        await ctx.close()
      }
    },
  )

  test.skipIf(!hasDatabase)(
    'public sandbox views omit backend when the node has not announced it',
    async () => {
      const ctx = await publicContext()
      try {
        const made = await ctx.request('/sandboxes', 'POST', {
          image: 'alpine:3.22',
          start: false,
        })
        expect(made.status).toBe(StatusCodes.CREATED)
        const box = (await made.json()) as { backend?: unknown }
        expect(box.backend).toBeUndefined()
      } finally {
        await ctx.close()
      }
    },
  )
})
