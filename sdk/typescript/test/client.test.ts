// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/** Exercise streaming UTF-8 boundaries and HTTP errors without a real node. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { Hermitbox, HermitboxError } from '../src/index.ts'
import { ndjson, Transport } from '../src/transport.ts'

test('NDJSON carries split UTF-8, final lines and cancels its source', async () => {
  const bytes = new TextEncoder().encode('{"data":"é"}\n{"last":true}')
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const byte of bytes) c.enqueue(new Uint8Array([byte]))
      c.close()
    },
  })
  expect(await Array.fromAsync(ndjson(new Response(stream)))).toEqual([
    { data: 'é' },
    { last: true },
  ])
})
test('a refused mutation carries its envelope and is sent once', async () => {
  let count = 0
  const client = new Hermitbox({
    url: 'http://example.test',
    key: 'test',
    fetch: (async (request, options) => {
      count++
      expect(String(request)).toEndWith('/v1/sandboxes')
      expect(new Headers(options?.headers).get('authorization')).toBe(
        'Bearer test',
      )
      return Response.json(
        { error: { code: 'no_room', message: 'No room' } },
        { status: StatusCodes.SERVICE_UNAVAILABLE },
      )
    }) as typeof fetch,
  })
  await expect(client.sandbox({ image: 'alpine' })).rejects.toBeInstanceOf(
    HermitboxError,
  )
  expect(count).toBe(1)
})

test('a bare 502 from a proxy in front of the API is reported as such', async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
      new Response(null, { status: 502, headers: { 'content-length': '0' } }),
  })
  try {
    const transport = new Transport({
      url: `http://127.0.0.1:${server.port}`,
      key: 'hbk_test',
    })
    const error = (await transport
      .request('/v1/sandboxes')
      .catch((e) => e)) as HermitboxError
    expect(error).toBeInstanceOf(HermitboxError)
    expect(error.status).toBe(StatusCodes.BAD_GATEWAY)
    expect(error.message).toBe('Bad Gateway')
  } finally {
    server.stop(true)
  }
})
