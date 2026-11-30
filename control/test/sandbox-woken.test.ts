// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Verify sandbox.woken events carry source, tier and durationMs across direct and edge wakes. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { ndjson } from '../../sdk/typescript/src/transport.ts'
import contract from '../openapi/hermitbox.openapi.json'
import { EdgeService } from '../src/edge-service.ts'
import { hasDatabase } from './nodes.ts'
import { publicContext } from './public-context.ts'

interface WokenEvent {
  id: string | number
  at: string
  kind: 'sandbox.woken'
  data: {
    source: 'request' | 'edge'
    tier: 'resumed' | 'booted' | 'restored'
    durationMs: number
  }
}

test.skipIf(!hasDatabase)(
  'sandbox.woken records source, tier (booted, resumed, restored) and durationMs for request and edge wakes',
  async () => {
    const wokenData = contract.components.schemas.SandboxWokenData
    expect(wokenData.required.slice().sort()).toEqual([
      'durationMs',
      'source',
      'tier',
    ])
    expect(wokenData.properties.tier.enum).toEqual([
      'resumed',
      'booted',
      'restored',
    ])
    const ctx = await publicContext()
    try {
      const made = await ctx.request('/sandboxes', 'POST', {
        image: 'alpine:3.22',
        ports: [{ name: 'web', port: 8080, audience: 'public' }],
      })
      expect(made.status).toBe(StatusCodes.CREATED)
      const { id } = (await made.json()) as { id: string }

      // 1. Direct wake after stop-sleep -> booted
      expect((await ctx.request(`/sandboxes/${id}/sleep`, 'POST')).status).toBe(
        StatusCodes.OK,
      )
      const booted = (await (
        await ctx.request(`/sandboxes/${id}/wake`, 'POST')
      ).json()) as { tier: string }
      expect(booted.tier).toBe('booted')

      // 2. Direct wake that resumes saved memory -> resumed
      expect((await ctx.request(`/sandboxes/${id}/sleep`, 'POST')).status).toBe(
        StatusCodes.OK,
      )
      ctx.nodes.once(/^POST \/v1\/workloads\/.*\/start$/, async (answer) => ({
        ...(answer() as Record<string, unknown>),
        resumed: true,
      }))
      const resumed = (await (
        await ctx.request(`/sandboxes/${id}/wake`, 'POST')
      ).json()) as { tier: string }
      expect(resumed.tier).toBe('resumed')

      // 3. Direct wake from resting -> restored
      expect((await ctx.request(`/sandboxes/${id}/rest`, 'POST')).status).toBe(
        StatusCodes.OK,
      )
      const restored = (await (
        await ctx.request(`/sandboxes/${id}/wake`, 'POST')
      ).json()) as { tier: string }
      expect(restored.tier).toBe('restored')

      // 4. Edge-initiated wake -> source: 'edge'
      expect((await ctx.request(`/sandboxes/${id}/sleep`, 'POST')).status).toBe(
        StatusCodes.OK,
      )
      const edge = new EdgeService(ctx.db, ctx.boxes, 'sandboxes.test')
      const sleeping = (await edge.routes()).routes.find(
        (route) => route.sandbox === id,
      )
      if (!sleeping?.state)
        throw new Error('Expected an asleep edge route for the sandbox')
      await edge.wake(sleeping.id)

      const response = await ctx.request(`/sandboxes/${id}/events`)
      expect(response.status).toBe(StatusCodes.OK)
      const body = (await response.json()) as {
        events: Array<{ kind: string; data: unknown }>
      }
      const woken = body.events.filter(
        (entry): entry is WokenEvent => entry.kind === 'sandbox.woken',
      )
      expect(woken).toHaveLength(4)
      expect(
        woken.map((entry) => ({
          source: entry.data.source,
          tier: entry.data.tier,
        })),
      ).toEqual([
        { source: 'request', tier: 'booted' },
        { source: 'request', tier: 'resumed' },
        { source: 'request', tier: 'restored' },
        { source: 'edge', tier: 'booted' },
      ])
      for (const entry of woken) {
        expect(Number.isInteger(entry.data.durationMs)).toBe(true)
        expect(entry.data.durationMs).toBeGreaterThanOrEqual(0)
      }

      const streamed = await ctx.request(
        `/sandboxes/${id}/events?stream=true&follow=false`,
      )
      expect(streamed.status).toBe(StatusCodes.OK)
      const streamedWoken = (
        await Array.fromAsync(
          ndjson<{ kind: string; data: WokenEvent['data'] }>(streamed),
        )
      ).filter((entry) => entry.kind === 'sandbox.woken')
      expect(streamedWoken.map((entry) => entry.data)).toEqual(
        woken.map((entry) => entry.data),
      )
    } finally {
      await ctx.close()
    }
  },
)
