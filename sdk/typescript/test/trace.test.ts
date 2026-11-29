// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/** A client without a collector still has a request identity it can take to its operator. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { Hermitbox, HermitboxError } from '../src/index.ts'

test('SDK errors expose the request trace without an exporter or a retry', async () => {
  const sent: string[] = []
  const client = new Hermitbox({
    url: 'http://example.test',
    key: 'private-test-key',
    fetch: (async (_request, options) => {
      const parent = new Headers(options?.headers).get('traceparent')
      expect(parent).toMatch(/^00-[a-f0-9]{32}-[a-f0-9]{16}-[a-f0-9]{2}$/)
      if (!parent) throw new Error('missing trace context')
      const id = parent.split('-')[1]
      expect(id).not.toBe('0'.repeat(32))
      expect(parent.split('-')[2]).not.toBe('0'.repeat(16))
      sent.push(parent)
      return Response.json(
        { error: { code: 'no_room', message: 'No room' } },
        {
          status: StatusCodes.SERVICE_UNAVAILABLE,
          headers: { traceparent: `00-${id}-dba592a6173b420b-01` },
        },
      )
    }) as typeof fetch,
  })
  for (let i = 0; i < 2; i++) {
    const failure = await client
      .sandbox({ image: 'alpine' })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(HermitboxError)
    expect(failure).toMatchObject({ traceId: sent[i]?.split('-')[1] })
  }
  expect(sent).toHaveLength(2)
  expect(sent[0]?.split('-')[1]).not.toEqual(sent[1]?.split('-')[1])
})
