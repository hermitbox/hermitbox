// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The archive store as the fleet uses it: the deployment's own store, through the same port as
 * every archive, with the fleet's copies under a prefix of their own. The store's credentials stay
 * in the control plane; a node only ever holds short-lived presigned URLs for one object.
 */

import { createHash, type Hash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { StatusCodes } from 'http-status-codes'
import { type ArchiveKeyRing, MAX_AGE_HEADER_BYTES } from './archive-keys.ts'
import type { ArchiveStore } from './archive-store.ts'
import { HOUR_S, MINUTE_MS, MINUTE_S } from './durations.ts'
import type {
  ArchiveTarget,
  DownloadTarget,
  PutPart,
  UploadTarget,
} from './runtime-model.ts'
import { FLEET_TLS } from './tls.ts'

/** A presigned URL is checked when a transfer starts, so this only has to cover the wait to start. */
const URL_TTL_SECONDS = 30 * MINUTE_S
/** A copy in parts reads its source once per part, the last of them hours after the first. */
const RANGES_TTL_SECONDS = 12 * HOUR_S
/** A part sent this many times without an answer fails the copy, as it does on a node. */
const PART_TRIES = 3
/** A PUT that moves no bytes for this long is given up. */
const STALL_MS = 5 * MINUTE_MS

export class FleetStore {
  readonly #store: ArchiveStore
  readonly #deployment: string

  constructor(store: ArchiveStore, deployment: string) {
    this.#store = store
    this.#deployment = deployment
  }

  /** Where a copy of a server's data lives: one object per `fleet_archives` row. */
  objectKey(workload: string, archive: string, encrypted = false): string {
    return `fleet/${this.#deployment}/${workload}/${archive}.${encrypted ? 'tar.gz.age' : 'tar.gz'}`
  }

  /** For a node to write a copy to: in one PUT, or in parts when it is larger than one carries. */
  target(key: string): Promise<ArchiveTarget> {
    return this.#store.archiveTarget(key, URL_TTL_SECONDS, 'runtime')
  }

  /** For a node to download from. */
  getUrl(key: string): Promise<DownloadTarget> {
    return this.#store.presignGet(key, URL_TTL_SECONDS, 'runtime')
  }

  /** Reads up to `maxBytes` from the beginning of a stored object (for header unwrapping). */
  async readPrefix(key: string, maxBytes: number): Promise<Uint8Array> {
    const source = await this.#store.presignGet(key, URL_TTL_SECONDS, 'browser')
    const response = await fetch(source.url, {
      headers: { range: `bytes=0-${maxBytes - 1}` },
    })
    if (!response.ok || response.body === null)
      throw new TransferFailed(
        `The store answered ${response.status}`,
        response.status,
      )
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done || !value) break
        const need = Math.min(value.length, maxBytes - total)
        if (need > 0) {
          chunks.push(need === value.length ? value : value.subarray(0, need))
          total += need
        }
        if (total >= maxBytes) break
      }
    } finally {
      await reader.cancel().catch(() => undefined)
    }
    return Buffer.concat(chunks, total)
  }

  head(key: string): Promise<{ sizeBytes: number } | null> {
    return this.#store.head(key)
  }

  delete(key: string): Promise<void> {
    return this.#store.delete(key)
  }

  /**
   * Streams an object to a target someone else presigned (the application's archive), hashing it
   * on the way, through this process: the store holds both, but a presigned link can't be the
   * target of a copy inside it. When `options.decrypt` is supplied, unwraps the `age` header first
   * to verify the plaintext length and streams decrypted `.tar.gz` bytes to the target while
   * verifying the ciphertext SHA-256.
   */
  async copyTo(
    key: string,
    target: ArchiveTarget,
    options?: {
      decrypt?: ArchiveKeyRing
      expectedCiphertextSha256?: string | null
    },
  ): Promise<{ sizeBytes: number; sha256: string }> {
    const held = await this.#store.head(key)
    if (held === null) throw new Error(`The store holds nothing at ${key}`)
    const size = held.sizeBytes
    if (options?.decrypt) {
      return this.#copyDecrypted(
        key,
        size,
        target,
        options.decrypt,
        options.expectedCiphertextSha256,
      )
    }
    const source = await this.#store.presignGet(
      key,
      RANGES_TTL_SECONDS,
      'browser',
    )
    let hash = createHash('sha256')
    if (size <= target.maxPutBytes) {
      await send(source.url, null, target.put, hash)
      return { sizeBytes: size, sha256: hash.digest('hex') }
    }
    const parts = await target.inParts(size)
    try {
      const count = Math.ceil(size / parts.partSize)
      if (count > parts.urls.length)
        throw new Error(
          `${size} bytes need ${count} parts; the store gave ${parts.urls.length}`,
        )
      const put: PutPart[] = []
      for (let number = 1; number <= count; number++) {
        const start = (number - 1) * parts.partSize
        const range: [number, number] = [
          start,
          Math.min(size, start + parts.partSize) - 1,
        ]
        const to = { url: parts.urls[number - 1] ?? '', headers: parts.headers }
        for (let attempt = 1; ; attempt++) {
          // The hash as it stood before this part, so a part sent again is hashed once.
          const trying = hash.copy()
          try {
            put.push({
              number,
              etag: await send(source.url, range, to, trying),
            })
            hash = trying
            break
          } catch (error) {
            if (attempt >= PART_TRIES || !passing(error)) throw error
          }
        }
      }
      await parts.complete(put)
    } catch (error) {
      await parts
        .abort()
        .catch((error) =>
          console.error(
            'Archive multipart abort failed',
            error instanceof Error ? error.name : 'error',
          ),
        )
      throw error
    }
    return { sizeBytes: size, sha256: hash.digest('hex') }
  }

  async #copyDecrypted(
    key: string,
    cipherSize: number,
    target: ArchiveTarget,
    decrypt: ArchiveKeyRing,
    expectedCiphertextSha256?: string | null,
  ): Promise<{ sizeBytes: number; sha256: string }> {
    const prefix = await this.readPrefix(key, MAX_AGE_HEADER_BYTES)
    const { headerBytes } = await decrypt.unwrapHeader(prefix)
    const plaintextSize = decrypt.plaintextSize(cipherSize, headerBytes)
    const source = await this.#store.presignGet(
      key,
      RANGES_TTL_SECONDS,
      'browser',
    )
    if (plaintextSize <= target.maxPutBytes) {
      return sendDecrypted(
        source.url,
        cipherSize,
        plaintextSize,
        expectedCiphertextSha256 ?? null,
        target.put,
        decrypt,
      )
    }
    const workDir = await mkdtemp(join(tmpdir(), 'hermitbox-decrypt-'))
    try {
      await chmod(workDir, 0o700)
      const decryptedPath = join(workDir, 'archive.tar.gz')
      const { plainSha256 } = await spoolDecrypted(
        source.url,
        cipherSize,
        plaintextSize,
        expectedCiphertextSha256 ?? null,
        decrypt,
        decryptedPath,
      )
      await uploadDecryptedParts(decryptedPath, plaintextSize, target)
      return { sizeBytes: plaintextSize, sha256: plainSha256 }
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  }
}

async function openCiphertextStream(from: string, expectedBytes: number) {
  const response = await fetch(from)
  if (!response.ok || response.body === null)
    throw new TransferFailed(
      `The store answered ${response.status}`,
      response.status,
    )
  const rawLength = response.headers.get('content-length')
  if (rawLength !== null) {
    const length = Number(rawLength)
    if (!Number.isFinite(length) || length !== expectedBytes)
      throw new Error(`The store gave ${length} of ${expectedBytes} bytes`)
  }
  const cipherHash = createHash('sha256')
  let cipherBytes = 0
  const metered = (
    response.body as unknown as ReadableStream<Uint8Array>
  ).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        cipherHash.update(chunk)
        cipherBytes += chunk.length
        controller.enqueue(chunk)
      },
    }),
  )
  return {
    metered,
    verify(expectedSha256: string | null) {
      if (cipherBytes !== expectedBytes)
        throw new Error(
          `The store sent ${cipherBytes} of ${expectedBytes} bytes`,
        )
      if (expectedSha256 !== null) {
        const actual = cipherHash.digest('hex')
        if (actual !== expectedSha256)
          throw new Error(
            `The stored copy's bytes changed: ${actual}, not ${expectedSha256}`,
          )
      }
    },
  }
}

async function sendDecrypted(
  from: string,
  expectedCipherBytes: number,
  expectedPlainBytes: number,
  expectedCipherSha256: string | null,
  to: UploadTarget,
  decrypt: ArchiveKeyRing,
): Promise<{ sizeBytes: number; sha256: string }> {
  const source = await openCiphertextStream(from, expectedCipherBytes)
  const plainStream = await decrypt.decryptStream(source.metered)
  const plainHash = createHash('sha256')
  await putChunks(
    to,
    expectedPlainBytes,
    plainStream as unknown as AsyncIterable<Uint8Array>,
    plainHash,
    () => source.verify(expectedCipherSha256),
  )
  return { sizeBytes: expectedPlainBytes, sha256: plainHash.digest('hex') }
}

async function spoolDecrypted(
  from: string,
  expectedCipherBytes: number,
  expectedPlainBytes: number,
  expectedCipherSha256: string | null,
  decrypt: ArchiveKeyRing,
  outPath: string,
): Promise<{ plainSha256: string }> {
  const source = await openCiphertextStream(from, expectedCipherBytes)
  const plainStream = await decrypt.decryptStream(source.metered)
  const plainHash = createHash('sha256')
  let plainBytes = 0
  await pipeline(
    Readable.fromWeb(plainStream as unknown as WebReadableStream<Uint8Array>),
    new Transform({
      transform(chunk: Buffer, _enc, done) {
        plainHash.update(chunk)
        plainBytes += chunk.length
        done(null, chunk)
      },
    }),
    createWriteStream(outPath, { mode: 0o600 }),
  )
  source.verify(expectedCipherSha256)
  if (plainBytes !== expectedPlainBytes)
    throw new Error(
      `Decrypted archive wrote ${plainBytes} of ${expectedPlainBytes} bytes`,
    )
  return { plainSha256: plainHash.digest('hex') }
}

async function uploadDecryptedParts(
  filePath: string,
  size: number,
  target: ArchiveTarget,
): Promise<void> {
  const parts = await target.inParts(size)
  try {
    const count = Math.ceil(size / parts.partSize)
    if (count > parts.urls.length)
      throw new Error(
        `${size} bytes need ${count} parts; the store gave ${parts.urls.length}`,
      )
    const put: PutPart[] = []
    for (let number = 1; number <= count; number++) {
      const start = (number - 1) * parts.partSize
      const end = Math.min(size, start + parts.partSize) - 1
      const to = { url: parts.urls[number - 1] ?? '', headers: parts.headers }
      const length = end - start + 1
      for (let attempt = 1; ; attempt++) {
        try {
          const etag = await putChunks(
            to,
            length,
            createReadStream(filePath, {
              start,
              end,
            }) as AsyncIterable<Uint8Array>,
          )
          put.push({ number, etag })
          break
        } catch (error) {
          if (attempt >= PART_TRIES || !passing(error)) throw error
        }
      }
    }
    await parts.complete(put)
  } catch (error) {
    await parts
      .abort()
      .catch((abortError) =>
        console.error(
          'Archive multipart abort failed',
          abortError instanceof Error ? abortError.name : 'error',
        ),
      )
    throw error
  }
}

/** A request the store answered with an error, or that never got an answer (`status` 0). */
class TransferFailed extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

/** Worth sending again: the network, or the store busy; not a link it refuses. */
function passing(error: unknown): boolean {
  if (!(error instanceof TransferFailed)) return true
  return (
    error.status === 0 ||
    error.status === StatusCodes.REQUEST_TIMEOUT ||
    error.status === StatusCodes.TOO_MANY_REQUESTS ||
    error.status >= StatusCodes.INTERNAL_SERVER_ERROR
  )
}

/**
 * Bytes of an object (all of it, or the inclusive `range`) streamed from its URL to one PUT,
 * hashed on the way. Returns the ETag the PUT was answered with.
 */
async function send(
  from: string,
  range: [number, number] | null,
  to: UploadTarget,
  hash: Hash,
): Promise<string> {
  const response = await fetch(
    from,
    range === null
      ? {}
      : { headers: { range: `bytes=${range[0]}-${range[1]}` } },
  )
  if (!response.ok || response.body === null)
    throw new TransferFailed(
      `The store answered ${response.status}`,
      response.status,
    )
  const length = Number(response.headers.get('content-length') ?? Number.NaN)
  if (!Number.isFinite(length)) throw new Error('The store gave no length')
  if (
    range !== null &&
    (response.status !== StatusCodes.PARTIAL_CONTENT ||
      length !== range[1] - range[0] + 1)
  )
    throw new Error(
      `The store gave ${length} bytes for a ${range[1] - range[0] + 1}-byte range`,
    )
  return putChunks(
    to,
    length,
    response.body as unknown as AsyncIterable<Uint8Array>,
    hash,
  )
}

/** Streams exact-length `chunks` to one HTTP(S) PUT, waiting while drained so Bun never stalls. */
function putChunks(
  to: UploadTarget,
  length: number,
  chunks: AsyncIterable<Uint8Array>,
  hash?: Hash,
  beforeEnd?: () => void,
): Promise<string> {
  const url = new URL(to.url)
  const isHttps = url.protocol === 'https:'
  const request = isHttps ? https.request : http.request
  return new Promise<string>((resolve, reject) => {
    const put = request(
      url,
      {
        method: 'PUT',
        headers: { ...to.headers, 'content-length': String(length) },
        ...(isHttps ? { minVersion: FLEET_TLS.minVersion } : {}),
      },
      (answer) => {
        const status = answer.statusCode ?? 0
        answer.resume()
        if (status >= StatusCodes.MULTIPLE_CHOICES) {
          // Refused, perhaps before the bytes are all sent: what is left of them stays unsent.
          const refused = new TransferFailed(
            `The upload got HTTP ${status}`,
            status,
          )
          reject(refused)
          put.destroy(refused)
          return
        }
        answer.on('error', (error) =>
          reject(new TransferFailed(error.message, 0)),
        )
        answer.on('end', () => resolve(String(answer.headers.etag ?? '')))
      },
    )
    put.on('error', (error) => reject(new TransferFailed(error.message, 0)))
    put.setTimeout(STALL_MS, () =>
      put.destroy(new Error(`The upload stalled for ${STALL_MS / 1000} s`)),
    )
    // Until the PUT takes more, or has ended: a write to one that ended never drains.
    const drained = () =>
      new Promise<void>((ready) => {
        const done = () => {
          put.off('drain', done)
          put.off('close', done)
          ready()
        }
        put.once('drain', done)
        put.once('close', done)
      })
    const write = async () => {
      let sent = 0
      // Leaving the loop early cancels the read, so the store's connection goes too.
      for await (const chunk of chunks) {
        if (put.destroyed)
          throw new TransferFailed(
            'The upload ended before its bytes were sent',
            0,
          )
        hash?.update(chunk)
        sent += chunk.length
        if (!put.write(chunk)) await drained()
      }
      if (sent !== length)
        throw new Error(`The store sent ${sent} of ${length} bytes`)
      beforeEnd?.()
      put.end()
    }
    write().catch((error: unknown) => {
      put.destroy()
      reject(
        error instanceof TransferFailed
          ? error
          : new TransferFailed(String(error), 0),
      )
    })
  })
}
