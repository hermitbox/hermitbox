// SPDX-License-Identifier: AGPL-3.0-only
/** Release downloads over a real loopback socket: a connection reset mid-body or a 5xx answer is
 * tried again, a refusal is not. Not for signature or archive checks (bundle.test.ts). */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getReasonPhrase, StatusCodes } from 'http-status-codes'
import {
  DOWNLOAD_ATTEMPTS,
  downloadReleaseAsset,
} from '../src/bundle-download.ts'

const BODY = 'the whole release asset'

/** A loopback HTTP server that answers each request in turn with the next of `answers`. */
async function serve(answers: ((socket: Socket) => void)[]) {
  let requests = 0
  const server = createServer((socket) => {
    socket.once('data', () => {
      const answer = answers[Math.min(requests, answers.length - 1)]
      requests++
      answer?.(socket)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return {
    base: `http://127.0.0.1:${address.port}`,
    requests: () => requests,
    close: () => server.close(),
  }
}

function answer(status: number, body = '') {
  return (socket: Socket) =>
    socket.end(
      `HTTP/1.1 ${status} ${getReasonPhrase(status)}\r\n` +
        `content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
    )
}

/** Promises the whole body, sends part of it, then resets the connection. */
function reset(socket: Socket) {
  socket.write(
    `HTTP/1.1 ${StatusCodes.OK} ${getReasonPhrase(StatusCodes.OK)}\r\n` +
      `content-length: ${Buffer.byteLength(BODY)}\r\n\r\n${BODY.slice(0, 5)}`,
    () => socket.resetAndDestroy(),
  )
}

function directory() {
  return mkdtempSync(join(tmpdir(), 'hermitbox-download-'))
}

test('a connection reset mid-download is tried again from an empty file', async () => {
  const server = await serve([reset, answer(StatusCodes.OK, BODY)])
  const dir = directory()
  try {
    const target = join(dir, 'asset')
    await downloadReleaseAsset(server.base, 'asset', target, 1024, 0)
    expect(readFileSync(target, 'utf8')).toBe(BODY)
    expect(server.requests()).toBe(2)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a 5xx answer is tried again, a bounded number of times', async () => {
  const server = await serve([answer(StatusCodes.SERVICE_UNAVAILABLE)])
  const dir = directory()
  try {
    await expect(
      downloadReleaseAsset(server.base, 'asset', join(dir, 'asset'), 1024, 0),
    ).rejects.toThrow('Release asset asset unavailable')
    expect(server.requests()).toBe(DOWNLOAD_ATTEMPTS)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a missing asset, an over-budget one and an existing target are final', async () => {
  const missing = await serve([answer(StatusCodes.NOT_FOUND)])
  const large = await serve([answer(StatusCodes.OK, BODY)])
  const dir = directory()
  try {
    await expect(
      downloadReleaseAsset(missing.base, 'asset', join(dir, 'a'), 1024, 0),
    ).rejects.toThrow('Release asset asset unavailable')
    expect(missing.requests()).toBe(1)

    await expect(
      downloadReleaseAsset(large.base, 'asset', join(dir, 'b'), 4, 0),
    ).rejects.toThrow('exceeds the staging budget')
    expect(large.requests()).toBe(1)

    const existing = join(dir, 'c')
    writeFileSync(existing, 'kept')
    await expect(
      downloadReleaseAsset(large.base, 'asset', existing, 1024, 0),
    ).rejects.toThrow()
    expect(readFileSync(existing, 'utf8')).toBe('kept')
    expect(large.requests()).toBe(2)
  } finally {
    missing.close()
    large.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an existing target survives a transient failure before the answer that would replace it', async () => {
  const server = await serve([
    answer(StatusCodes.SERVICE_UNAVAILABLE),
    answer(StatusCodes.OK, BODY),
  ])
  const dir = directory()
  try {
    const existing = join(dir, 'asset')
    writeFileSync(existing, 'kept')
    await expect(
      downloadReleaseAsset(server.base, 'asset', existing, 1024, 0),
    ).rejects.toThrow()
    expect(readFileSync(existing, 'utf8')).toBe('kept')
    expect(server.requests()).toBe(2)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
