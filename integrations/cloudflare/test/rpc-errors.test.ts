// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Tests that an error a container's Durable Object throws reaches the control
 * API's caller with its own code and status: workerd's RPC delivers a
 * `ContainerBackendError` as an `Error` with its name and own fields, and
 * `withBackendErrors` turns it back into one.
 *
 * This module does not run workerd; `worker-sandbox.test.ts` covers the
 * Durable Object itself.
 */

import { describe, expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import {
  backendErrorFromRpc,
  CLOUDFLARE_MANAGED_IMAGE,
  CloudflareContainerBackend,
  type CloudflareInstanceRuntime,
  ContainerBackendError,
  type ContainerInspection,
  type ControlStore,
  handleControlRequest,
  type StoredSandbox,
  withBackendErrors,
} from '../src/index.ts'

/** A `ContainerBackendError` as RPC delivers it: its name and own fields, not its class. */
function overRpc(error: ContainerBackendError): Error {
  return Object.assign(new Error(error.message), {
    name: error.name,
    code: error.code,
    missing: error.missing,
    remediation: error.remediation,
  })
}

describe('backend errors across Durable Object RPC', () => {
  test('turns a delivered backend error back into one, keeping its fields', () => {
    const sent = new ContainerBackendError(
      'backend_failed',
      'The sandbox did not sleep',
      'SNAPSHOTS',
      'Sleep it again',
    )
    const back = backendErrorFromRpc(overRpc(sent))
    expect(back).toBeInstanceOf(ContainerBackendError)
    expect(back).toMatchObject({
      code: 'backend_failed',
      message: 'The sandbox did not sleep',
      missing: 'SNAPSHOTS',
      remediation: 'Sleep it again',
    })
    const other = new TypeError('not ours')
    expect(backendErrorFromRpc(other)).toBe(other)
  })

  test('answers a sleep the Durable Object refused with its code over HTTP', async () => {
    let record: ContainerInspection | null = null
    const runtime = {
      readRecord: async () => record,
      startWithGeneration: async (generation, config) => {
        record = {
          id: 'sbx-rpc',
          generation,
          state: 'running',
          backend: { engine: 'cloudflare', rootless: true },
          isolation: 'container',
          guarantees: {},
          image: config.image,
        } as ContainerInspection
        return record
      },
      waitForPorts: async () => undefined,
      sleep: async () => {
        throw overRpc(
          new ContainerBackendError(
            'backend_failed',
            'The sandbox did not sleep: saving /data to R2 failed',
            'SNAPSHOTS',
          ),
        )
      },
    } as Partial<CloudflareInstanceRuntime> as CloudflareInstanceRuntime
    const backend = new CloudflareContainerBackend({
      declaredImages: () => ({ default: CLOUDFLARE_MANAGED_IMAGE }),
      instance: () => withBackendErrors(runtime),
    })
    const sandboxes = new Map<string, StoredSandbox>()
    const store = {
      getSandbox: async (id: string) => sandboxes.get(id) ?? null,
      findSandboxByName: async () => null,
      putSandbox: async (rec: StoredSandbox) => {
        sandboxes.set(rec.id, rec)
      },
      getIdempotent: async () => null,
      putIdempotent: async () => undefined,
    } as Partial<ControlStore> as ControlStore
    const call = (path: string, body: unknown) =>
      handleControlRequest(
        new Request(`https://cf.test${path}`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer rpc-key',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        }),
        { apiKey: 'rpc-key', tokenSecret: 'rpc-secret', backend, store },
      )
    const created = await call('/v1/sandboxes', {
      entrypoint: ['sleep', '300'],
    })
    expect(created.status).toBe(StatusCodes.CREATED)
    const { id } = (await created.json()) as { id: string }
    const slept = await call(`/v1/sandboxes/${id}/sleep`, {})
    expect(slept.status).toBe(StatusCodes.BAD_GATEWAY)
    expect(
      ((await slept.json()) as { error: { code: string } }).error.code,
    ).toBe('backend_failed')
  })
})
