// SPDX-License-Identifier: AGPL-3.0-only
/** A push's body is held to the push limit, as sent and as decompressed. */
import { expect, test } from 'bun:test'
import { readBody } from '../src/body.ts'

const MOST = 1024 * 1024

const post = (body: Uint8Array, gzip: boolean) =>
  new Request('https://push.test/app/git-receive-pack', {
    method: 'POST',
    headers: gzip ? { 'content-encoding': 'gzip' } : {},
    body: body as Uint8Array<ArrayBuffer>,
  })

const gzipped = async (bytes: Uint8Array) =>
  new Uint8Array(
    await new Response(
      new Blob([bytes as Uint8Array<ArrayBuffer>])
        .stream()
        .pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer(),
  )

test('a body within the limit is read whole, decompressed', async () => {
  const sent = new TextEncoder().encode('0000 a push\n')
  const read = await readBody(post(await gzipped(sent), true), MOST)
  expect(read.whole).toBe(true)
  expect(read.body).toEqual(sent)
})

test('a body past the limit as sent is refused', async () => {
  const read = await readBody(post(new Uint8Array(2 * MOST), false), MOST)
  expect(read.whole).toBe(false)
})

test('a small gzip body that decompresses past the limit is refused, and stops there', async () => {
  const sent = await gzipped(new Uint8Array(32 * MOST))
  expect(sent.length).toBeLessThan(MOST)
  const read = await readBody(post(sent, true), MOST)
  expect(read.whole).toBe(false)
  expect(read.body.length).toBeLessThan(2 * MOST)
})
