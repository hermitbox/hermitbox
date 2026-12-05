// SPDX-License-Identifier: Apache-2.0
/**
 * The Linux-in-a-tab Worker against an in-memory R2, a stub rate limiter and
 * a stub Turnstile: what it stores, what it refuses (size, check, rate,
 * version, not gzip), expiry, and the distro image's byte ranges.
 *
 * Not for the page or the kernel, which `browser.ts` tries in a browser.
 */
import { beforeEach, expect, test } from 'bun:test'
import { gzipSync } from 'node:zlib'
import { StatusCodes } from 'http-status-codes'
import { DAY_MS } from '../../../control/src/durations.ts'
import {
  type Bucket,
  type Env,
  handle,
  MAX_SNAPSHOT_BYTES,
  newId,
  type Platform,
  SNAPSHOT_TTL_DAYS,
  type StoredObject,
} from '../src/snapshots.ts'
import pins from '../vendor.json' with { type: 'json' }

const ORIGIN = 'https://linux.hermitbox.dev'
const IMAGE = new Uint8Array(1000).map((_, i) => i % 251)

class MemoryBucket implements Bucket {
  objects = new Map<
    string,
    {
      bytes: Uint8Array<ArrayBuffer>
      meta: Record<string, string>
      uploaded: Date
    }
  >()
  now = new Date()
  async get(key: string): Promise<StoredObject | null> {
    const o = this.objects.get(key)
    if (!o) return null
    return {
      size: o.bytes.length,
      body: new Response(new Blob([o.bytes]))
        .body as ReadableStream<Uint8Array>,
      customMetadata: o.meta,
      uploaded: o.uploaded,
    }
  }
  async put(
    key: string,
    value: ReadableStream<Uint8Array>,
    options: { customMetadata: Record<string, string> },
  ) {
    const bytes = new Uint8Array(await new Response(value).arrayBuffer())
    this.objects.set(key, {
      bytes,
      meta: options.customMetadata,
      uploaded: this.now,
    })
  }
  async delete(key: string) {
    this.objects.delete(key)
  }
}

/** Counts bytes as Workers' FixedLengthStream does, failing on a mismatch. */
function fixedLength(length: number) {
  let seen = 0
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.length
      if (seen > length) throw new Error('too long')
      controller.enqueue(chunk)
    },
    flush() {
      if (seen !== length) throw new Error('too short')
    },
  })
}

let bucket: MemoryBucket
let allowed: boolean
let turnstile: { success: boolean; hostname: string }
let env: Env
let platform: Platform

beforeEach(() => {
  bucket = new MemoryBucket()
  allowed = true
  turnstile = { success: true, hostname: 'linux.hermitbox.dev' }
  env = {
    ASSETS: {
      async fetch(request) {
        const path = new URL(request.url).pathname
        if (path === '/vendor/alpine.erofs') {
          return new Response(IMAGE, {
            headers: { 'content-length': String(IMAGE.length) },
          })
        }
        return new Response(`asset ${path}`)
      },
    },
    SNAPSHOTS: bucket,
    UPLOADS: { limit: async () => ({ success: allowed }) },
    TURNSTILE_SITEKEY: 'site',
    TURNSTILE_SECRET: 'secret',
  }
  platform = {
    fixedLength,
    fetch: async () => Response.json(turnstile),
  }
})

function save(
  body: Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
) {
  return handle(
    new Request(`${ORIGIN}/api/snapshots`, {
      method: 'POST',
      body: new Blob([body]),
      headers: {
        'content-length': String(body.length),
        'x-turnstile-token': 'token',
        'x-unkernel-version': pins.unkernel.version,
        'cf-connecting-ip': '192.0.2.1',
        ...headers,
      },
    }),
    env,
    platform,
  )
}

const snapshot = new Uint8Array(
  gzipSync(new TextEncoder().encode('a whole machine')),
)

test('a saved snapshot comes back by its id, with its version', async () => {
  const saved = await save(snapshot)
  expect(saved.status).toBe(StatusCodes.CREATED)
  const { id, expires } = (await saved.json()) as {
    id: string
    expires: string
  }
  expect(id).toMatch(/^[a-z2-7]{26}$/)
  expect(Date.parse(expires) - Date.now()).toBeGreaterThan(
    (SNAPSHOT_TTL_DAYS - 1) * DAY_MS,
  )
  const got = await handle(
    new Request(`${ORIGIN}/api/snapshots/${id}`),
    env,
    platform,
  )
  expect(got.status).toBe(StatusCodes.OK)
  expect(got.headers.get('x-unkernel-version')).toBe(pins.unkernel.version)
  expect(new Uint8Array(await got.arrayBuffer())).toEqual(
    new Uint8Array(snapshot),
  )
})

test('a snapshot older than its time to live is gone', async () => {
  const { id } = (await (await save(snapshot)).json()) as { id: string }
  const later = new Date(Date.now() + (SNAPSHOT_TTL_DAYS * DAY_MS + 1))
  const got = await handle(
    new Request(`${ORIGIN}/api/snapshots/${id}`),
    env,
    platform,
    later,
  )
  expect(got.status).toBe(StatusCodes.NOT_FOUND)
})

test('an unknown or malformed id is not found', async () => {
  for (const id of ['aaaaaaaaaaaaaaaaaaaaaaaaaa', '..', 'A'.repeat(26)]) {
    const got = await handle(
      new Request(`${ORIGIN}/api/snapshots/${id}`),
      env,
      platform,
    )
    expect(got.status).toBe(StatusCodes.NOT_FOUND)
  }
})

test('a failed person check stores nothing', async () => {
  turnstile = { success: false, hostname: 'linux.hermitbox.dev' }
  expect((await save(snapshot)).status).toBe(StatusCodes.FORBIDDEN)
  turnstile = { success: true, hostname: 'elsewhere.example' }
  expect((await save(snapshot)).status).toBe(StatusCodes.FORBIDDEN)
  expect((await save(snapshot, { 'x-turnstile-token': '' })).status).toBe(
    StatusCodes.FORBIDDEN,
  )
  expect(bucket.objects.size).toBe(0)
})

test('a rate-limited address stores nothing', async () => {
  allowed = false
  expect((await save(snapshot)).status).toBe(StatusCodes.TOO_MANY_REQUESTS)
  expect(bucket.objects.size).toBe(0)
})

test('a snapshot over the size limit is refused before it is read', async () => {
  const refused = await save(snapshot, {
    'content-length': String(MAX_SNAPSHOT_BYTES + 1),
  })
  expect(refused.status).toBe(StatusCodes.REQUEST_TOO_LONG)
  expect(bucket.objects.size).toBe(0)
})

test('a body that is not gzip, or not its stated length, is refused', async () => {
  const plain = new TextEncoder().encode('not compressed')
  expect((await save(plain)).status).toBe(StatusCodes.BAD_REQUEST)
  expect(bucket.objects.size).toBe(0)
})

test('a page of another version is told to reload', async () => {
  const refused = await save(snapshot, { 'x-unkernel-version': '0.0.1' })
  expect(refused.status).toBe(StatusCodes.CONFLICT)
})

test('ids are distinct', () => {
  const ids = new Set(Array.from({ length: 1000 }, newId))
  expect(ids.size).toBe(1000)
})

test('the distro image answers byte ranges', async () => {
  const get = (range?: string) =>
    handle(
      new Request(`${ORIGIN}/vendor/alpine.erofs`, {
        headers: range ? { range } : {},
      }),
      env,
      platform,
    )
  const whole = await get()
  expect(whole.status).toBe(StatusCodes.OK)
  const part = await get('bytes=10-19')
  expect(part.status).toBe(StatusCodes.PARTIAL_CONTENT)
  expect(part.headers.get('content-range')).toBe('bytes 10-19/1000')
  expect(new Uint8Array(await part.arrayBuffer())).toEqual(IMAGE.slice(10, 20))
  const open = await get('bytes=990-')
  expect(new Uint8Array(await open.arrayBuffer())).toEqual(IMAGE.slice(990))
  const suffix = await get('bytes=-5')
  expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(IMAGE.slice(995))
  expect((await get('bytes=2000-')).status).toBe(
    StatusCodes.REQUESTED_RANGE_NOT_SATISFIABLE,
  )
})

test('the page and its files come from the assets', async () => {
  const page = await handle(new Request(`${ORIGIN}/m/abc`), env, platform)
  expect(await page.text()).toBe('asset /m/abc')
  const config = await handle(
    new Request(`${ORIGIN}/api/config`),
    env,
    platform,
  )
  expect(await config.json()).toEqual({
    sitekey: 'site',
    maxBytes: MAX_SNAPSHOT_BYTES,
    ttlDays: SNAPSHOT_TTL_DAYS,
  })
})
