// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The input mirror at cache.hbx.sh: pinned build inputs CI downloads, kept in R2 under
 * their SHA-256 so a run reads them here when their upstream is down. Anyone may read; readers
 * check every digest themselves, so the mirror is a cache they never trust. Only main's CI writes
 * (`oidc.ts`), and a write is kept only when its bytes hash to the name it is written under.
 *
 * Routes: `GET`/`HEAD /sha256/<hex>` and `PUT /sha256/<hex>`; everything else is 404.
 *
 * Not for anything a reader has no digest for, nor for listing or deleting what is kept.
 */
import { StatusCodes } from 'http-status-codes'
import { DAY_S } from '../../../control/src/durations.ts'
import limits from '../limits.json' with { type: 'json' }
import { Keys, POLICY, Refused, verify } from './oidc.ts'

/** The part of R2's binding this Worker uses. */
export interface Bucket {
  head(key: string): Promise<{ size: number } | null>
  get(
    key: string,
  ): Promise<{ size: number; body: ReadableStream<Uint8Array> } | null>
  put(
    key: string,
    value: ReadableStream<Uint8Array>,
    options: { sha256: string; httpMetadata: { contentType: string } },
  ): Promise<unknown>
  delete(key: string): Promise<void>
}

export interface Env {
  INPUTS: Bucket
}

/** The streams Workers give beyond the web platform: an incremental digest and a known length. */
export interface Platform {
  sha256(): {
    writable: WritableStream<Uint8Array>
    digest: Promise<ArrayBuffer>
  }
  fixedLength(length: number): TransformStream<Uint8Array, Uint8Array>
}

interface WorkersGlobals {
  crypto: {
    DigestStream: new (
      algorithm: string,
    ) => WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> }
  }
  FixedLengthStream: new (
    length: number,
  ) => TransformStream<Uint8Array, Uint8Array>
}

const workers: Platform = {
  sha256() {
    const stream = new (
      globalThis as unknown as WorkersGlobals
    ).crypto.DigestStream('SHA-256')
    return { writable: stream, digest: stream.digest }
  },
  fixedLength: (length) =>
    new (globalThis as unknown as WorkersGlobals).FixedLengthStream(length),
}

/**
 * Cloudflare's request body limit (developers.cloudflare.com/workers/platform/limits/), in
 * decimal megabytes so a body this size always gets through. scripts/mirror-inputs.py reads it too.
 */
export const MAX_INPUT_BYTES: number = limits.maxInputBytes
const IMMUTABLE = `public, max-age=${365 * DAY_S}, immutable`
const CONTENT_TYPE = 'application/octet-stream'
const ROUTE = /^\/sha256\/([0-9a-f]{64})$/

const answer = (status: number, headers?: HeadersInit) =>
  new Response(null, { status, headers })

class TooLarge extends Error {}

function hex(digest: ArrayBuffer): string {
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

async function read(
  request: Request,
  bucket: Bucket,
  digest: string,
): Promise<Response> {
  const key = `sha256/${digest}`
  const found =
    request.method === 'HEAD' ? await bucket.head(key) : await bucket.get(key)
  if (!found) return answer(StatusCodes.NOT_FOUND)
  const body =
    'body' in found ? (found.body as ReadableStream<Uint8Array>) : null
  const headers = {
    'Content-Type': CONTENT_TYPE,
    'Content-Length': String(found.size),
    'Cache-Control': IMMUTABLE,
    ETag: `"${digest}"`,
  }
  return new Response(body, { status: StatusCodes.OK, headers })
}

async function write(
  request: Request,
  bucket: Bucket,
  digest: string,
  keys: Keys,
  platform: Platform,
) {
  const [scheme, token] = (request.headers.get('Authorization') ?? '').split(
    ' ',
  )
  if (scheme !== 'Bearer' || !token)
    return answer(StatusCodes.UNAUTHORIZED, { 'WWW-Authenticate': 'Bearer' })
  try {
    await verify(token, keys, POLICY)
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    return error.reason === 'forbidden'
      ? answer(StatusCodes.FORBIDDEN)
      : answer(StatusCodes.UNAUTHORIZED, {
          'WWW-Authenticate': 'Bearer error="invalid_token"',
        })
  }
  const declared = request.headers.get('Content-Length')
  if (declared === null || !/^[0-9]+$/.test(declared) || !request.body)
    return answer(StatusCodes.LENGTH_REQUIRED)
  const length = Number(declared)
  if (length > MAX_INPUT_BYTES) return answer(StatusCodes.REQUEST_TOO_LONG)
  const key = `sha256/${digest}`
  if (await bucket.head(key)) {
    await request.body.cancel()
    return answer(StatusCodes.OK)
  }
  const hashing = platform.sha256()
  const hasher = hashing.writable.getWriter()
  let seen = 0
  let over = false
  let hashed = false
  const meter = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      seen += chunk.byteLength
      if (seen > MAX_INPUT_BYTES || seen > length) {
        over = true
        throw new TooLarge('Body is longer than it declared')
      }
      await hasher.write(chunk)
      controller.enqueue(chunk)
    },
    async flush() {
      await hasher.close()
      hashed = true
    },
  })
  const stream = request.body
    .pipeThrough(meter)
    .pipeThrough(platform.fixedLength(length))
  try {
    // R2 checks the SHA-256 itself and stores nothing whose bytes differ from it.
    await bucket.put(key, stream, {
      sha256: digest,
      httpMetadata: { contentType: CONTENT_TYPE },
    })
  } catch (error) {
    if (over) return answer(StatusCodes.REQUEST_TOO_LONG)
    if (hashed && hex(await hashing.digest) !== digest)
      return answer(StatusCodes.BAD_REQUEST)
    throw error
  }
  // R2 has already refused other bytes; this keeps the guarantee where R2's own check is absent.
  if (!hashed || hex(await hashing.digest) !== digest) {
    await bucket.delete(key)
    return answer(StatusCodes.BAD_REQUEST)
  }
  return answer(StatusCodes.OK)
}

/** The Worker, with its key set and platform streams given, so tests can supply their own. */
export function mirror(
  keys: Keys = new Keys(POLICY.jwks),
  platform: Platform = workers,
) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const digest = ROUTE.exec(new URL(request.url).pathname)?.[1]
      if (!digest) return answer(StatusCodes.NOT_FOUND)
      if (request.method === 'GET' || request.method === 'HEAD')
        return read(request, env.INPUTS, digest)
      if (request.method === 'PUT')
        return write(request, env.INPUTS, digest, keys, platform)
      return answer(StatusCodes.METHOD_NOT_ALLOWED, { Allow: 'GET, HEAD, PUT' })
    },
  }
}

export default mirror()
