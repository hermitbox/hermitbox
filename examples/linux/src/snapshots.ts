// SPDX-License-Identifier: Apache-2.0
/**
 * What the Worker behind the Linux-in-a-tab page (`worker.ts`) answers: it
 * serves the static page and stores the machines people save.
 *
 * - `GET /api/config`: the Turnstile site key and the limits the page shows.
 * - `POST /api/snapshots`: a gzip-compressed snapshot, at most
 *   `MAX_SNAPSHOT_BYTES`, after a Turnstile check and a per-address rate
 *   limit; answers with its id. R2 deletes it after `SNAPSHOT_TTL_DAYS` (a
 *   lifecycle rule), and this Worker refuses it from then on.
 * - `GET /api/snapshots/<id>`: one saved snapshot.
 * - `GET /source/<file>`: the source of the kernel the page serves (GPL-2.0).
 * - `GET /vendor/alpine.erofs`: the distro image, with the Range requests the
 *   kernel reads it by, which static assets alone don't answer everywhere.
 * - Anything else: the page's static files, with `/m/<id>` answered by the page.
 *
 * Not for running anything: the machine runs in the visitor's tab, never here.
 * Not for Workers' own globals either, which `worker.ts` passes in.
 */
import { StatusCodes } from 'http-status-codes'
import { DAY_MS, DAY_S, HOUR_S } from '../../../control/src/durations.ts'
import limits from '../../../infra/cache/limits.json' with { type: 'json' }
import pins from '../vendor.json' with { type: 'json' }

/** The largest compressed snapshot kept: an idle 512 MiB guest is far smaller. */
export const MAX_SNAPSHOT_BYTES = Math.min(
  64 * 1024 * 1024,
  limits.maxInputBytes,
)
export const SNAPSHOT_TTL_DAYS = 7
/** 26 characters of base32: 130 random bits. */
const ID = /^[a-z2-7]{26}$/
const ROUTE_SNAPSHOT = /^\/api\/snapshots\/([^/]+)$/
const ROUTE_SOURCE = /^\/source\/(unkernel-[0-9a-f]{40}\.tar\.gz)$/
const RANGED = new Set(['/vendor/alpine.erofs'])
const RANGE = /^bytes=(\d*)-(\d*)$/
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
/** The first two bytes of every gzip stream (RFC 1952). */
const GZIP_MAGIC = [0x1f, 0x8b]

/** The part of R2's object this Worker reads. */
export interface StoredObject {
  size: number
  body: ReadableStream<Uint8Array>
  customMetadata?: Record<string, string>
  uploaded: Date
}

/** The part of R2's binding this Worker uses. */
export interface Bucket {
  get(key: string): Promise<StoredObject | null>
  put(
    key: string,
    value: ReadableStream<Uint8Array>,
    options: {
      httpMetadata: { contentType: string }
      customMetadata: Record<string, string>
    },
  ): Promise<unknown>
  delete(key: string): Promise<void>
}

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> }
  SNAPSHOTS: Bucket
  /** Workers' rate limiting binding, keyed by the client's address. */
  UPLOADS: { limit(options: { key: string }): Promise<{ success: boolean }> }
  TURNSTILE_SITEKEY: string
  TURNSTILE_SECRET: string
}

/** What a Worker gives beyond the web platform, replaced in tests. */
export interface Platform {
  fixedLength(length: number): TransformStream<Uint8Array, Uint8Array>
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
}

const json = (status: number, body: unknown, headers?: HeadersInit) =>
  Response.json(body, { status, headers })

const refuse = (status: number, error: string) => json(status, { error })

/** A new snapshot id: 16 random bytes in lowercase base32, without padding. */
export function newId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
  const bytes = crypto.getRandomValues(new Uint8Array(17))
  let bits = 0
  let value = 0
  let id = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5 && id.length < 26) {
      bits -= 5
      id += alphabet[(value >>> bits) & 31]
    }
  }
  return id
}

/** Asks Turnstile whether `token` is a fresh pass for this hostname. */
async function verifyTurnstile(
  env: Env,
  platform: Platform,
  token: string,
  address: string,
  hostname: string,
): Promise<boolean> {
  const form = new FormData()
  form.append('secret', env.TURNSTILE_SECRET)
  form.append('response', token)
  if (address) form.append('remoteip', address)
  const response = await platform.fetch(SITEVERIFY, {
    method: 'POST',
    body: form,
  })
  if (!response.ok) return false
  const outcome = (await response.json()) as {
    success?: boolean
    hostname?: string
    metadata?: { result_with_testing_key?: boolean }
  }
  if (outcome.success !== true) return false
  // Cloudflare's test secret, which local runs use, passes any page as "example.com";
  // a real secret never answers with it.
  return (
    outcome.hostname === hostname ||
    outcome.metadata?.result_with_testing_key === true
  )
}

/**
 * Passes a body through unchanged, refusing it unless it starts as gzip
 * does. The length is checked by `fixedLength`, against Content-Length.
 */
function gzipOnly(): TransformStream<Uint8Array, Uint8Array> {
  let checked = 0
  return new TransformStream({
    transform(chunk, controller) {
      for (let i = 0; i < chunk.length && checked < GZIP_MAGIC.length; i++) {
        if (chunk[i] !== GZIP_MAGIC[checked]) {
          throw new Error('not a gzip stream')
        }
        checked++
      }
      controller.enqueue(chunk)
    },
    flush() {
      if (checked < GZIP_MAGIC.length) throw new Error('not a gzip stream')
    },
  })
}

async function upload(
  request: Request,
  env: Env,
  platform: Platform,
  now: Date,
): Promise<Response> {
  const address = request.headers.get('cf-connecting-ip') ?? ''
  const { success } = await env.UPLOADS.limit({ key: address || 'unknown' })
  if (!success) {
    return refuse(
      StatusCodes.TOO_MANY_REQUESTS,
      'too many saves from your address; wait a minute and try again',
    )
  }
  if (request.headers.get('x-unkernel-version') !== pins.unkernel.version) {
    return refuse(
      StatusCodes.CONFLICT,
      'this page is out of date; reload it and save again',
    )
  }
  const length = Number(request.headers.get('content-length'))
  if (!Number.isSafeInteger(length) || length <= 0) {
    return refuse(StatusCodes.LENGTH_REQUIRED, 'the snapshot has no length')
  }
  if (length > MAX_SNAPSHOT_BYTES) {
    return refuse(
      StatusCodes.REQUEST_TOO_LONG,
      `the snapshot is over the ${MAX_SNAPSHOT_BYTES / 1024 / 1024} MiB limit`,
    )
  }
  const token = request.headers.get('x-turnstile-token') ?? ''
  const hostname = new URL(request.url).hostname
  if (
    !token ||
    !(await verifyTurnstile(env, platform, token, address, hostname))
  ) {
    return refuse(StatusCodes.FORBIDDEN, 'the person check did not pass')
  }
  if (!request.body) {
    return refuse(StatusCodes.BAD_REQUEST, 'the snapshot is empty')
  }
  const id = newId()
  const body = request.body
    .pipeThrough(gzipOnly())
    .pipeThrough(platform.fixedLength(length))
  try {
    await env.SNAPSHOTS.put(`m/${id}`, body, {
      httpMetadata: { contentType: 'application/gzip' },
      customMetadata: {
        unkernel: pins.unkernel.version,
        created: now.toISOString(),
      },
    })
  } catch {
    return refuse(
      StatusCodes.BAD_REQUEST,
      'the snapshot was not a whole gzip stream of the length it said',
    )
  }
  const expires = new Date(now.getTime() + SNAPSHOT_TTL_DAYS * DAY_MS)
  return json(StatusCodes.CREATED, { id, expires: expires.toISOString() })
}

async function download(id: string, env: Env, now: Date): Promise<Response> {
  if (!ID.test(id)) return refuse(StatusCodes.NOT_FOUND, 'no such machine')
  const object = await env.SNAPSHOTS.get(`m/${id}`)
  if (!object) return refuse(StatusCodes.NOT_FOUND, 'no such machine')
  const age = now.getTime() - object.uploaded.getTime()
  if (age > SNAPSHOT_TTL_DAYS * DAY_MS) {
    await object.body.cancel()
    return refuse(StatusCodes.NOT_FOUND, 'no such machine')
  }
  return new Response(object.body, {
    headers: {
      'content-type': 'application/gzip',
      'content-length': String(object.size),
      'cache-control': `private, max-age=${HOUR_S}`,
      'x-unkernel-version': object.customMetadata?.unkernel ?? '',
    },
  })
}

async function source(file: string, env: Env): Promise<Response> {
  const object = await env.SNAPSHOTS.get(`source/${file}`)
  if (!object) return refuse(StatusCodes.NOT_FOUND, 'no such file')
  return new Response(object.body, {
    headers: {
      'content-type': 'application/gzip',
      'content-length': String(object.size),
      'content-disposition': `attachment; filename="${file}"`,
      'cache-control': `public, max-age=${DAY_S}`,
    },
  })
}

/**
 * A static file answered with one byte range when the request asks for one
 * (RFC 9110, section 14). A range the assets already answered passes as it is.
 */
export async function ranged(request: Request, env: Env): Promise<Response> {
  const asset = await env.ASSETS.fetch(request)
  const range = request.headers.get('range')
  if (!range || asset.status !== StatusCodes.OK) return asset
  const headers = new Headers(asset.headers)
  headers.set('accept-ranges', 'bytes')
  // Compressing a byte range would change the bytes it counts.
  headers.set('content-type', 'application/octet-stream')
  headers.set('cache-control', `public, max-age=${DAY_S}, no-transform`)
  const bytes = new Uint8Array(await asset.arrayBuffer())
  const match = RANGE.exec(range.trim())
  let start = Number(match?.[1] || Number.NaN)
  let end = Number(match?.[2] || Number.NaN)
  if (match && match[1] === '' && match[2] !== '') {
    start = Math.max(0, bytes.length - end)
    end = bytes.length - 1
  } else if (match && Number.isNaN(end)) {
    end = bytes.length - 1
  }
  if (!match || Number.isNaN(start) || start > end || start >= bytes.length) {
    headers.set('content-range', `bytes */${bytes.length}`)
    headers.delete('content-length')
    return new Response(null, {
      status: StatusCodes.REQUESTED_RANGE_NOT_SATISFIABLE,
      headers,
    })
  }
  end = Math.min(end, bytes.length - 1)
  headers.set('content-range', `bytes ${start}-${end}/${bytes.length}`)
  headers.set('content-length', String(end - start + 1))
  const body = request.method === 'HEAD' ? null : bytes.slice(start, end + 1)
  return new Response(body, { status: StatusCodes.PARTIAL_CONTENT, headers })
}

/** Answers one request; `platform` and `now` are the tests' to replace. */
export async function handle(
  request: Request,
  env: Env,
  platform: Platform,
  now = new Date(),
): Promise<Response> {
  const url = new URL(request.url)
  const { pathname } = url
  const method = request.method
  if (pathname === '/api/config' && method === 'GET') {
    return json(StatusCodes.OK, {
      sitekey: env.TURNSTILE_SITEKEY,
      maxBytes: MAX_SNAPSHOT_BYTES,
      ttlDays: SNAPSHOT_TTL_DAYS,
    })
  }
  if (pathname === '/api/snapshots') {
    if (method !== 'POST') {
      return refuse(StatusCodes.METHOD_NOT_ALLOWED, 'POST a snapshot here')
    }
    return upload(request, env, platform, now)
  }
  const snapshot = ROUTE_SNAPSHOT.exec(pathname)
  if (snapshot) {
    if (method !== 'GET') {
      return refuse(StatusCodes.METHOD_NOT_ALLOWED, 'GET a snapshot here')
    }
    return download(snapshot[1] ?? '', env, now)
  }
  const sourceFile = ROUTE_SOURCE.exec(pathname)
  if (sourceFile && method === 'GET') return source(sourceFile[1] ?? '', env)
  if (RANGED.has(pathname)) return ranged(request, env)
  if (pathname.startsWith('/api/')) {
    return refuse(StatusCodes.NOT_FOUND, 'no such route')
  }
  return env.ASSETS.fetch(request)
}
