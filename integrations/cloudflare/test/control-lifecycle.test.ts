// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Targeted edge-case tests for `@hermitbox/cloudflare` control-plane and agent
 * handlers: concurrent create idempotency reservation, `keepAlive` lifetime
 * bounds, and `stdoutTruncated` / `stderrTruncated` reporting beyond
 * `SDK_DEFAULTS.captureBytes`.
 * Does not exercise Durable Object SQLite storage or live Cloudflare workers.
 */

import { describe, expect, test } from 'bun:test'
import type { ContainerInspection } from 'hermitbox/backend'
import { StatusCodes } from 'http-status-codes'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import {
  CloudflareContainerBackend,
  type CloudflareContainerHost,
  type ControlStore,
  handleAgentRequest,
  handleControlRequest,
  ProcessRegistry,
  type StoredSandbox,
  type StoredSnapshot,
} from '../src/index.ts'

const API_KEY = 'hbx-test-key'
const TOKEN_SECRET = 'hbx-test-secret'

function createMinimalControlHarness() {
  const sandboxes = new Map<string, StoredSandbox>()
  const snapshots = new Map<string, StoredSnapshot>()
  const inspections = new Map<string, ContainerInspection>()
  const idempotent = new Map<
    string,
    Awaited<ReturnType<ControlStore['getIdempotent']>>
  >()

  const host: CloudflareContainerHost = {
    declaredImages: () => ({
      default: 'registry.cloudflare.com/test/node:24',
      node: 'registry.cloudflare.com/test/node:24',
      python: 'registry.cloudflare.com/test/python:3.12',
    }),
    instance: (id) => ({
      readRecord: async () => inspections.get(id) ?? null,
      startWithGeneration: async (generation, config) => {
        const rec: ContainerInspection = {
          id,
          generation,
          state: 'running',
          backend: { engine: 'cloudflare', rootless: true },
          isolation: 'container',
          guarantees: {
            'memory-limit': true,
            'cpu-limit': true,
            'private-network': true,
            'private-pids': true,
            'host-firewall': config.egress.hostFirewall,
            'own-kernel': false,
            'memory-sleep': false,
            'separate-users': false,
            'browser-sandbox': false,
          },
          image: config.image,
        }
        inspections.set(id, rec)
        return rec
      },
      endpoint: async (port) => ({
        port,
        host: `${id}-${port}.cf.test`,
        url: `https://${id}-${port}.cf.test`,
        protocol: 'https',
      }),
      waitForPorts: async () => undefined,
      signal: async () => undefined,
      sleep: async () => undefined,
      wake: async () => {
        const rec = inspections.get(id)
        if (!rec) throw new Error('missing')
        return rec
      },
      destroy: async () => {
        inspections.delete(id)
      },
      exec: async () => ({
        code: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        killed: false,
        durationMs: 1,
      }),
      logs: async () => '',
      setInactivityTimeout: async () => undefined,
      snapshot: async () => ({
        id: 'snap-1',
        sizeBytes: 0,
        at: new Date().toISOString(),
        dir: '/data',
      }),
      restore: async () => undefined,
    }),
    deleteSnapshot: async () => true,
  }

  const store: ControlStore = {
    getSandbox: async (id) => sandboxes.get(id) ?? null,
    findSandboxByName: async (project, name) =>
      [...sandboxes.values()].find(
        (s) => s.project === project && s.name === name,
      ) ?? null,
    listSandboxes: async (project) =>
      [...sandboxes.values()].filter((s) => s.project === project),
    listAllSandboxes: async () => [...sandboxes.values()],
    putSandbox: async (rec) => {
      sandboxes.set(rec.id, rec)
    },
    deleteSandbox: async (id) => sandboxes.delete(id),
    getSnapshot: async (id) => snapshots.get(id) ?? null,
    listSnapshots: async (sandboxId) =>
      [...snapshots.values()].filter((s) => s.sandbox === sandboxId),
    putSnapshot: async (rec) => {
      snapshots.set(rec.id, rec)
    },
    deleteSnapshot: async () => false,
    getIdempotent: async (project, key) =>
      idempotent.get(`${project}:${key}`) ?? null,
    putIdempotent: async (project, key, entry) => {
      idempotent.set(`${project}:${key}`, entry)
    },
  }

  const backend = new CloudflareContainerBackend(host)
  const request = (path: string, body: unknown, idempotencyKey?: string) =>
    handleControlRequest(
      new Request(`https://cf.example${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${API_KEY}`,
          'content-type': 'application/json',
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
      }),
      {
        apiKey: API_KEY,
        tokenSecret: TOKEN_SECRET,
        backend,
        store,
        edgeDomain: 'cf.example',
      },
    )

  return { backend, sandboxes, request }
}

const noopFiles = {
  readFile: async () => new Uint8Array(),
  writeFile: async () => undefined,
  removeFile: async () => undefined,
  stat: async () => ({
    name: 'data',
    kind: 'directory' as const,
    size: 0,
    modified: 0,
  }),
  list: async () => [],
  mkdir: async () => undefined,
  move: async () => undefined,
}

describe('Cloudflare control and agent edge cases', () => {
  test('deduplicates concurrent create calls sharing an Idempotency-Key', async () => {
    const harness = createMinimalControlHarness()
    const origStart = harness.backend.start.bind(harness.backend)
    let bootStarts = 0
    let markEntered: () => void = () => undefined
    const enteredBoot = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    let releaseBoot: () => void = () => undefined
    const bootGate = new Promise<void>((resolve) => {
      releaseBoot = resolve
    })
    harness.backend.start = async (spec) => {
      bootStarts += 1
      markEntered()
      await bootGate
      return origStart(spec)
    }

    const firstReq = harness.request(
      '/v1/sandboxes',
      { image: 'node' },
      'concurrent-create-key',
    )
    await enteredBoot
    const secondReq = harness.request(
      '/v1/sandboxes',
      { image: 'node' },
      'concurrent-create-key',
    )
    const mismatchReq = harness.request(
      '/v1/sandboxes',
      { image: 'python' },
      'concurrent-create-key',
    )
    releaseBoot()

    const [firstRes, secondRes, mismatchRes] = await Promise.all([
      firstReq,
      secondReq,
      mismatchReq,
    ])
    expect(firstRes.status).toBe(StatusCodes.CREATED)
    expect(secondRes.status).toBe(StatusCodes.CREATED)
    expect(mismatchRes.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)

    const firstView = (await firstRes.json()) as { id: string }
    const secondView = (await secondRes.json()) as { id: string }
    const mismatchErr = (await mismatchRes.json()) as {
      error: { code: string }
    }
    expect(secondView.id).toBe(firstView.id)
    expect(mismatchErr.error.code).toBe('idempotency_key_reused')
    expect(bootStarts).toBe(1)
    expect(harness.sandboxes.size).toBe(1)
  })

  test('keepAlive preserves unlimited lifetimes and never shortens deadlines', async () => {
    const harness = createMinimalControlHarness()

    const unlimitedRes = await harness.request('/v1/sandboxes', {
      image: 'node',
    })
    const unlimited = (await unlimitedRes.json()) as { id: string }
    const keptUnlimited = (await (
      await harness.request(`/v1/sandboxes/${unlimited.id}/lifetime`, {
        keepAlive: 60,
      })
    ).json()) as { expiresAt: string | null }
    expect(keptUnlimited.expiresAt).toBe(null)

    const ttlRes = await harness.request('/v1/sandboxes', {
      image: 'node',
      ttl: 3600,
    })
    const ttlBox = (await ttlRes.json()) as {
      id: string
      expiresAt: string | null
    }
    const initialMs = Date.parse(ttlBox.expiresAt ?? '')

    const shorter = (await (
      await harness.request(`/v1/sandboxes/${ttlBox.id}/lifetime`, {
        keepAlive: 30,
      })
    ).json()) as { expiresAt: string | null }
    expect(Date.parse(shorter.expiresAt ?? '')).toBeGreaterThanOrEqual(
      initialMs,
    )

    const longer = (await (
      await harness.request(`/v1/sandboxes/${ttlBox.id}/lifetime`, {
        keepAlive: 7200,
      })
    ).json()) as { expiresAt: string | null }
    expect(Date.parse(longer.expiresAt ?? '')).toBeGreaterThan(initialMs)
  })

  test('reports stdoutTruncated and stderrTruncated beyond captureBytes', async () => {
    const runAndReadExit = async (stdout: string, stderr: string) => {
      const reg = new ProcessRegistry()
      const startRes = await handleAgentRequest(
        new Request('https://cf.example/_hermitbox/processes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ command: ['cat'] }),
        }),
        {
          exec: async () => ({
            code: 0,
            stdout,
            stderr,
            timedOut: false,
            killed: false,
            durationMs: 2,
          }),
          files: noopFiles,
        },
        reg,
      )
      expect(startRes.status).toBe(StatusCodes.OK)
      const { id } = (await startRes.json()) as { id: string }
      const outRes = await handleAgentRequest(
        new Request(`https://cf.example/_hermitbox/processes/${id}/output`),
        {
          exec: async () => {
            throw new Error('unexpected exec')
          },
          files: noopFiles,
        },
        reg,
      )
      const events = (await outRes.text())
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              type: string
              result?: { stdoutTruncated: boolean; stderrTruncated: boolean }
            },
        )
      return events.find((event) => event.type === 'exit')?.result
    }

    const oversized = 'x'.repeat(SDK_DEFAULTS.captureBytes + 1024)
    expect(await runAndReadExit(oversized, '')).toMatchObject({
      stdoutTruncated: true,
      stderrTruncated: false,
    })
    expect(await runAndReadExit('', oversized)).toMatchObject({
      stdoutTruncated: false,
      stderrTruncated: true,
    })
  })
})
