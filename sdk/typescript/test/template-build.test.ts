// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** A template build whose sandbox the node refused to make leaves nothing behind. */
import { expect, test } from 'bun:test'
import type { Sandbox, SandboxOptions } from '../src/handles.ts'
import { BUILD_LABEL, buildTemplate } from '../src/template.ts'
import type { Transport } from '../src/transport.ts'
import { HermitboxError } from '../src/transport.ts'

test('a build whose create is refused deletes the record its create left', async () => {
  const asked: string[] = []
  let made: SandboxOptions | undefined
  const http = {
    request: async (path: string, method = 'GET') => {
      asked.push(`${method} ${path}`)
      if (method === 'GET') return { sandboxes: [{ id: 'sb_failed' }] }
      return {}
    },
  } as unknown as Transport
  const create = async (options: SandboxOptions): Promise<Sandbox> => {
    made = options
    throw new HermitboxError(
      404,
      'not_found',
      'No such image: ghcr.io/hermitbox/hermitbox-browser:0.0.0',
    )
  }
  await expect(
    buildTemplate(http, create, {
      name: 'browser',
      from: 'ghcr.io/hermitbox/hermitbox-browser:0.0.0',
    }),
  ).rejects.toThrow('No such image')
  const label = made?.labels?.[BUILD_LABEL]
  expect(label).toBeString()
  expect(asked).toEqual([
    `GET /v1/sandboxes?${new URLSearchParams({ labels: JSON.stringify({ [BUILD_LABEL]: label }) })}`,
    'DELETE /v1/sandboxes/sb_failed',
  ])
})
