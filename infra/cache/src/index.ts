// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The cache Worker at cache.hbx.sh, backed by Cloudflare R2:
 * - `/sha256/<hex>`: immutable mirror of pinned build inputs (`INPUTS` bucket), verified by SHA-256.
 * - `/token`: exchanges a trusted main GitHub Actions OIDC JWT for a 2-hour HS256 write session.
 * - `/sccache/<repo>/<key>`: WebDAV-compatible Rust build cache (`SCCACHE` bucket); public reads
 *   for pull requests and forks, trusted main writes only.
 * - `/builds/chunks/<hex>` and `/builds/manifests/<kind>/<hex>.json`: content-addressed build
 *   outputs (`BUILDS` bucket: process-tools, process-tools-sources, vm-artifacts, vm-upstream,
 *   debug-daemon, template-images, and host-bundle) so CI, Any host, and Release reuse
 *   identical builds.
 *
 * Not for listing or deleting cached objects (R2 lifecycle rules expire stale caches).
 */
import { StatusCodes } from 'http-status-codes'
import { DAY_S } from '../../../control/src/durations.ts'
import limits from '../limits.json' with { type: 'json' }
import {
  BUILDS_POLICY,
  CACHE_POLICY,
  jwtAlgorithm,
  Keys,
  POLICY,
  type Policy,
  Refused,
  signSession,
  verify,
  verifySession,
} from './oidc.ts'

/** The part of R2's binding this Worker uses. */
export interface Bucket {
  head(key: string): Promise<{ size: number } | null>
  get(
    key: string,
  ): Promise<{ size: number; body: ReadableStream<Uint8Array> } | null>
  put(
    key: string,
    value: ReadableStream<Uint8Array> | Uint8Array | string,
    options?: {
      sha256?: string
      httpMetadata?: { contentType: string }
      onlyIf?: Headers
    },
  ): Promise<unknown>
  delete(key: string): Promise<void>
}

export interface Env {
  INPUTS: Bucket
  SCCACHE?: Bucket
  BUILDS?: Bucket
  SESSION_KEY?: string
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
const MAX_MANIFEST_BYTES = 1_048_576
const MAX_SCCACHE_KEY_LENGTH = 256
const IMMUTABLE = `public, max-age=${365 * DAY_S}, immutable`
const CACHE_CONTROL_SCCACHE = `public, max-age=${7 * DAY_S}`
const CONTENT_TYPE = 'application/octet-stream'
const SHA256_RE = /^[0-9a-f]{64}$/
const ROUTE_SHA256 = /^\/sha256\/([0-9a-f]{64})$/
const ROUTE_SCCACHE = /^\/sccache\/(hermitbox|desktop)(?:\/(.*))?$/
const ROUTE_BUILD_CHUNK = /^\/builds\/chunks\/([0-9a-f]{64})$/
const ROUTE_BUILD_MANIFEST =
  /^\/builds\/manifests\/(process-tools|process-tools-sources|vm-artifacts|vm-upstream|debug-daemon|template-images|host-bundle)\/([0-9a-f]{64})\.json$/
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/

const SCCACHE_REPOS: Record<string, string> = {
  hermitbox: 'hermitbox/hermitbox',
  desktop: 'hermitbox/desktop',
}

const answer = (status: number, headers?: HeadersInit) =>
  new Response(null, { status, headers })

class TooLarge extends Error {}

function hex(digest: ArrayBuffer): string {
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

function bearerToken(request: Request): string | null {
  const [scheme, token] = (request.headers.get('Authorization') ?? '').split(
    ' ',
  )
  return scheme === 'Bearer' && token ? token : null
}

function authError(error: Refused): Response {
  return error.reason === 'forbidden'
    ? answer(StatusCodes.FORBIDDEN)
    : answer(StatusCodes.UNAUTHORIZED, {
        'WWW-Authenticate': 'Bearer error="invalid_token"',
      })
}

async function authorize(
  request: Request,
  keys: Keys,
  policy: Policy,
  sessionKey?: string,
  allowSession = false,
): Promise<{ repository: string } | Response> {
  const token = bearerToken(request)
  if (!token)
    return answer(StatusCodes.UNAUTHORIZED, { 'WWW-Authenticate': 'Bearer' })
  try {
    if (allowSession && sessionKey && jwtAlgorithm(token) === 'HS256') {
      const claims = await verifySession(token, sessionKey, policy.repository)
      return { repository: String(claims.sub) }
    }
    const claims = await verify(token, keys, policy)
    return { repository: String(claims.repository) }
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    return authError(error)
  }
}

async function readObject(
  request: Request,
  bucket: Bucket,
  key: string,
  headers: Record<string, string>,
): Promise<Response> {
  const found =
    request.method === 'HEAD' ? await bucket.head(key) : await bucket.get(key)
  if (!found) return answer(StatusCodes.NOT_FOUND)
  const body =
    'body' in found ? (found.body as ReadableStream<Uint8Array>) : null
  return new Response(body, {
    status: StatusCodes.OK,
    headers: { 'Content-Length': String(found.size), ...headers },
  })
}

async function writeHashed(
  request: Request,
  bucket: Bucket,
  key: string,
  digest: string,
  keys: Keys,
  platform: Platform,
  policy: Policy,
  sessionKey?: string,
  allowSession = false,
): Promise<Response> {
  const auth = await authorize(request, keys, policy, sessionKey, allowSession)
  if (auth instanceof Response) return auth
  const declared = request.headers.get('Content-Length')
  if (declared === null || !/^[0-9]+$/.test(declared) || !request.body)
    return answer(StatusCodes.LENGTH_REQUIRED)
  const length = Number(declared)
  if (length > MAX_INPUT_BYTES) return answer(StatusCodes.REQUEST_TOO_LONG)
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

async function readBoundedBytes(
  request: Request,
  limit: number,
): Promise<Uint8Array | Response> {
  const declared = request.headers.get('Content-Length')
  if (declared !== null) {
    if (!/^[0-9]+$/.test(declared)) return answer(StatusCodes.BAD_REQUEST)
    if (Number(declared) > limit) return answer(StatusCodes.REQUEST_TOO_LONG)
  }
  if (!request.body) return new Uint8Array(0)
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel()
      return answer(StatusCodes.REQUEST_TOO_LONG)
    }
    chunks.push(value)
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

function validSccacheKey(raw: string): string | null {
  const clean = raw.replace(/\/+$/, '')
  if (!clean || clean.length > MAX_SCCACHE_KEY_LENGTH) return null
  const parts = clean.split('/')
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || !SAFE_SEGMENT.test(part))
      return null
  }
  return parts.join('/')
}

function propfindXml(href: string, size?: number): string {
  const modified = `<D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified>`
  const props =
    size === undefined
      ? `<D:resourcetype><D:collection/></D:resourcetype>${modified}`
      : `<D:resourcetype/>${modified}<D:getcontentlength>${size}</D:getcontentlength>`
  return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${href}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`
}

async function handleSccache(
  request: Request,
  env: Env,
  repoSlug: string,
  rawKey: string,
  keys: Keys,
  platform: Platform,
): Promise<Response> {
  if (!env.SCCACHE) return answer(StatusCodes.SERVICE_UNAVAILABLE)
  const repository = SCCACHE_REPOS[repoSlug]
  if (!repository) return answer(StatusCodes.NOT_FOUND)
  const isDirectory = rawKey === '' || rawKey.endsWith('/')
  const key = rawKey === '' ? '' : validSccacheKey(rawKey)
  if (key === null) return answer(StatusCodes.NOT_FOUND)
  const href = `/sccache/${repoSlug}/${key}${isDirectory && key ? '/' : ''}`
  const objectKey = `${repoSlug}/${key}`

  if (request.method === 'PROPFIND') {
    if (isDirectory) {
      return new Response(propfindXml(href), {
        status: StatusCodes.MULTI_STATUS,
        headers: { 'Content-Type': 'application/xml; charset=utf-8' },
      })
    }
    const found = await env.SCCACHE.head(objectKey)
    if (!found) return answer(StatusCodes.NOT_FOUND)
    return new Response(propfindXml(href, found.size), {
      status: StatusCodes.MULTI_STATUS,
      headers: { 'Content-Type': 'application/xml; charset=utf-8' },
    })
  }
  if (request.method === 'GET' || request.method === 'HEAD') {
    if (isDirectory) return answer(StatusCodes.OK)
    return readObject(request, env.SCCACHE, objectKey, {
      'Content-Type': CONTENT_TYPE,
      'Cache-Control': CACHE_CONTROL_SCCACHE,
    })
  }
  const policy: Policy = { ...CACHE_POLICY, repository }
  if (request.method === 'MKCOL') {
    const auth = await authorize(request, keys, policy, env.SESSION_KEY, true)
    if (auth instanceof Response) return auth
    return answer(StatusCodes.CREATED)
  }
  if (request.method === 'PUT') {
    if (isDirectory) return answer(StatusCodes.METHOD_NOT_ALLOWED)
    const auth = await authorize(request, keys, policy, env.SESSION_KEY, true)
    if (auth instanceof Response) return auth
    const declared = request.headers.get('Content-Length')
    if (declared !== null && /^[0-9]+$/.test(declared)) {
      const length = Number(declared)
      if (length > MAX_INPUT_BYTES) return answer(StatusCodes.REQUEST_TOO_LONG)
      if (length === 0) {
        await env.SCCACHE.put(objectKey, new Uint8Array(0), {
          httpMetadata: { contentType: CONTENT_TYPE },
        })
        return answer(StatusCodes.CREATED)
      }
      if (request.body) {
        const stream = request.body.pipeThrough(platform.fixedLength(length))
        await env.SCCACHE.put(objectKey, stream, {
          httpMetadata: { contentType: CONTENT_TYPE },
        })
        return answer(StatusCodes.CREATED)
      }
    }
    const bytes = await readBoundedBytes(request, MAX_INPUT_BYTES)
    if (bytes instanceof Response) return bytes
    await env.SCCACHE.put(objectKey, bytes, {
      httpMetadata: { contentType: CONTENT_TYPE },
    })
    return answer(StatusCodes.CREATED)
  }
  return answer(StatusCodes.METHOD_NOT_ALLOWED, {
    Allow: 'GET, HEAD, PUT, MKCOL, PROPFIND',
  })
}

function validManifest(
  parsed: unknown,
  kind: string,
  inputHash: string,
): boolean {
  if (!parsed || typeof parsed !== 'object') return false
  const doc = parsed as Record<string, unknown>
  if (doc.version !== 1 || doc.kind !== kind || doc.inputHash !== inputHash)
    return false
  if (!Array.isArray(doc.files) || doc.files.length === 0) return false
  for (const entry of doc.files) {
    if (!entry || typeof entry !== 'object') return false
    const file = entry as Record<string, unknown>
    if (
      typeof file.name !== 'string' ||
      !SAFE_SEGMENT.test(file.name) ||
      typeof file.sha256 !== 'string' ||
      !SHA256_RE.test(file.sha256) ||
      typeof file.bytes !== 'number' ||
      !Number.isInteger(file.bytes) ||
      file.bytes < 0 ||
      !Array.isArray(file.chunks)
    )
      return false
    for (const chunk of file.chunks) {
      if (!chunk || typeof chunk !== 'object') return false
      const part = chunk as Record<string, unknown>
      if (
        typeof part.sha256 !== 'string' ||
        !SHA256_RE.test(part.sha256) ||
        typeof part.bytes !== 'number' ||
        !Number.isInteger(part.bytes) ||
        part.bytes < 0
      )
        return false
    }
  }
  return true
}

async function handleManifest(
  request: Request,
  env: Env,
  kind: string,
  inputHash: string,
  keys: Keys,
): Promise<Response> {
  if (!env.BUILDS) return answer(StatusCodes.SERVICE_UNAVAILABLE)
  const key = `manifests/${kind}/${inputHash}.json`
  if (request.method === 'GET' || request.method === 'HEAD') {
    return readObject(request, env.BUILDS, key, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    })
  }
  if (request.method === 'PUT') {
    const auth = await authorize(
      request,
      keys,
      BUILDS_POLICY,
      env.SESSION_KEY,
      true,
    )
    if (auth instanceof Response) return auth
    const bytes = await readBoundedBytes(request, MAX_MANIFEST_BYTES)
    if (bytes instanceof Response) return bytes
    let parsed: unknown
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes))
    } catch {
      return answer(StatusCodes.BAD_REQUEST)
    }
    if (!validManifest(parsed, kind, inputHash))
      return answer(StatusCodes.BAD_REQUEST)
    const existsStatus =
      request.headers.get('If-None-Match')?.trim() === '*'
        ? StatusCodes.PRECONDITION_FAILED
        : StatusCodes.CONFLICT
    if (await env.BUILDS.head(key)) return answer(existsStatus)
    const stored = await env.BUILDS.put(key, bytes, {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: new Headers({ 'If-None-Match': '*' }),
    })
    if (stored === null) return answer(existsStatus)
    return answer(StatusCodes.OK)
  }
  return answer(StatusCodes.METHOD_NOT_ALLOWED, { Allow: 'GET, HEAD, PUT' })
}

async function handleToken(
  request: Request,
  env: Env,
  keys: Keys,
): Promise<Response> {
  if (request.method !== 'POST')
    return answer(StatusCodes.METHOD_NOT_ALLOWED, { Allow: 'POST' })
  if (!env.SESSION_KEY) return answer(StatusCodes.SERVICE_UNAVAILABLE)
  const auth = await authorize(request, keys, CACHE_POLICY)
  if (auth instanceof Response) return auth
  const session = await signSession(auth.repository, env.SESSION_KEY)
  return Response.json(
    { ...session, repository: auth.repository },
    { status: StatusCodes.OK, headers: { 'Cache-Control': 'no-store' } },
  )
}

/** The Worker, with its key set and platform streams given, so tests can supply their own. */
export function mirror(
  keys: Keys = new Keys(POLICY.jwks),
  platform: Platform = workers,
) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const { pathname } = new URL(request.url)
      if (pathname === '/token') return handleToken(request, env, keys)

      const digest = ROUTE_SHA256.exec(pathname)?.[1]
      if (digest) {
        if (request.method === 'GET' || request.method === 'HEAD')
          return readObject(request, env.INPUTS, `sha256/${digest}`, {
            'Content-Type': CONTENT_TYPE,
            'Cache-Control': IMMUTABLE,
            ETag: `"${digest}"`,
          })
        if (request.method === 'PUT')
          return writeHashed(
            request,
            env.INPUTS,
            `sha256/${digest}`,
            digest,
            keys,
            platform,
            POLICY,
          )
        return answer(StatusCodes.METHOD_NOT_ALLOWED, {
          Allow: 'GET, HEAD, PUT',
        })
      }

      const sccache = ROUTE_SCCACHE.exec(pathname)
      if (sccache) {
        return handleSccache(
          request,
          env,
          sccache[1] as string,
          sccache[2] ?? '',
          keys,
          platform,
        )
      }

      const chunk = ROUTE_BUILD_CHUNK.exec(pathname)?.[1]
      if (chunk) {
        if (!env.BUILDS) return answer(StatusCodes.SERVICE_UNAVAILABLE)
        if (request.method === 'GET' || request.method === 'HEAD')
          return readObject(request, env.BUILDS, `chunks/${chunk}`, {
            'Content-Type': CONTENT_TYPE,
            'Cache-Control': IMMUTABLE,
            ETag: `"${chunk}"`,
          })
        if (request.method === 'PUT')
          return writeHashed(
            request,
            env.BUILDS,
            `chunks/${chunk}`,
            chunk,
            keys,
            platform,
            BUILDS_POLICY,
            env.SESSION_KEY,
            true,
          )
        return answer(StatusCodes.METHOD_NOT_ALLOWED, {
          Allow: 'GET, HEAD, PUT',
        })
      }

      const manifest = ROUTE_BUILD_MANIFEST.exec(pathname)
      if (manifest) {
        return handleManifest(
          request,
          env,
          manifest[1] as string,
          manifest[2] as string,
          keys,
        )
      }

      return answer(StatusCodes.NOT_FOUND)
    },
  }
}

export default mirror()
