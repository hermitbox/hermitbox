// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The input mirror's Worker against an in-memory R2 and a generated signing key: its routes, who
 * may write (each check of the OIDC token), the digest that decides what is kept, and its size
 * limit. GitHub's key set is a stub serving the generated key; no network is reached.
 *
 * Not for Cloudflare's own streams, which the stand-ins below replace with node:crypto.
 */
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { StatusCodes } from 'http-status-codes'
import { MINUTE_MS, MINUTE_S } from '../../../control/src/durations.ts'
import {
  type Bucket,
  MAX_INPUT_BYTES,
  mirror,
  type Platform,
} from '../src/index.ts'
import { Keys, POLICY } from '../src/oidc.ts'

const sha256 = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex')
const BYTES = new TextEncoder().encode('pinned upstream archive\u0000')
const DIGEST = sha256(BYTES)
const ORIGIN = 'https://cache.hbx.sh'

async function collect(
  value: ReadableStream<Uint8Array> | Uint8Array | string,
) {
  if (typeof value === 'string') return new TextEncoder().encode(value)
  if (value instanceof Uint8Array) return new Uint8Array(value)
  return new Uint8Array(await new Response(value).arrayBuffer())
}

/** R2 as the Worker sees it, refusing a put whose bytes miss its sha256 as R2 does. */
class MemoryBucket implements Bucket {
  objects = new Map<string, Uint8Array<ArrayBuffer>>()
  puts = 0
  afterHeadMiss?: (key: string) => void
  async head(key: string) {
    const found = this.objects.get(key)
    if (!found) this.afterHeadMiss?.(key)
    return found ? { size: found.byteLength } : null
  }
  async get(key: string) {
    const found = this.objects.get(key)
    return found
      ? {
          size: found.byteLength,
          body: new Response(found).body as ReadableStream<Uint8Array>,
        }
      : null
  }
  async put(
    key: string,
    value: ReadableStream<Uint8Array> | Uint8Array | string,
    options?: {
      sha256?: string
      httpMetadata?: { contentType: string }
      onlyIf?: Headers
    },
  ) {
    this.puts += 1
    const bytes =
      value instanceof ReadableStream
        ? await collect(value)
        : typeof value === 'string'
          ? new TextEncoder().encode(value)
          : new Uint8Array(value)
    if (options?.sha256 && sha256(bytes) !== options.sha256)
      throw new Error('put: The SHA-256 checksum you specified did not match')
    if (
      options?.onlyIf?.get('If-None-Match')?.trim() === '*' &&
      this.objects.has(key)
    ) {
      return null
    }
    this.objects.set(key, bytes)
    return {}
  }
  async delete(key: string) {
    this.objects.delete(key)
  }
}

const platform: Platform = {
  sha256() {
    const hash = createHash('sha256')
    let done: (digest: ArrayBuffer) => void = () => {}
    const digest = new Promise<ArrayBuffer>((resolve) => {
      done = resolve
    })
    const writable = new WritableStream<Uint8Array>({
      write: (chunk) => void hash.update(chunk),
      close: () => done(new Uint8Array(hash.digest()).buffer),
    })
    return { writable, digest }
  },
  fixedLength(length) {
    let seen = 0
    return new TransformStream({
      transform(chunk, controller) {
        seen += chunk.byteLength
        controller.enqueue(chunk)
      },
      flush() {
        if (seen !== length)
          throw new Error(`FixedLengthStream did not see all expected bytes`)
      },
    })
  },
}

let signer: CryptoKey
let fetched: string[]
let now: number
let bucket: MemoryBucket
let worker: ReturnType<typeof mirror>
const KID = 'fixture-key'

beforeEach(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )
  signer = pair.privateKey
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
  fetched = []
  now = Date.parse('2026-11-28T12:00:00Z')
  setSystemTime(now)
  const keys = new Keys(POLICY.jwks, async (url) => {
    fetched.push(url)
    return Response.json({
      keys: [
        {
          kty: jwk.kty,
          n: jwk.n,
          e: jwk.e,
          kid: KID,
          alg: 'RS256',
          use: 'sig',
        },
      ],
    })
  })
  bucket = new MemoryBucket()
  worker = mirror(keys, platform)
})

afterEach(() => {
  setSystemTime()
})

const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url')

async function token(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
) {
  const seconds = Math.floor(now / 1000)
  const body = {
    iss: POLICY.issuer,
    aud: POLICY.audience,
    repository: 'hermitbox/hermitbox',
    ref: 'refs/heads/main',
    event_name: 'push',
    iat: seconds,
    nbf: seconds,
    exp: seconds + 5 * MINUTE_S,
    ...claims,
  }
  const signed = `${encode({ alg: 'RS256', typ: 'JWT', kid: KID, ...header })}.${encode(body)}`
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    signer,
    new TextEncoder().encode(signed),
  )
  return `${signed}.${Buffer.from(signature).toString('base64url')}`
}

async function put(
  bytes: Uint8Array<ArrayBuffer>,
  digest = DIGEST,
  bearer?: string,
  headers: Record<string, string> = {},
) {
  const authorization = bearer ?? (await token())
  return worker.fetch(
    new Request(`${ORIGIN}/sha256/${digest}`, {
      method: 'PUT',
      body: bytes,
      headers: {
        Authorization: `Bearer ${authorization}`,
        'Content-Length': String(bytes.byteLength),
        ...headers,
      },
    }),
    { INPUTS: bucket },
  )
}

const ask = (path: string, method = 'GET') =>
  worker.fetch(new Request(ORIGIN + path, { method }), { INPUTS: bucket })

test('a kept input is served immutable under its digest, GET and HEAD alike', async () => {
  expect((await put(BYTES)).status).toBe(StatusCodes.OK)
  const got = await ask(`/sha256/${DIGEST}`)
  expect(got.status).toBe(StatusCodes.OK)
  expect(new Uint8Array(await got.arrayBuffer())).toEqual(BYTES)
  expect(got.headers.get('Content-Type')).toBe('application/octet-stream')
  expect(got.headers.get('Content-Length')).toBe(String(BYTES.byteLength))
  expect(got.headers.get('Cache-Control')).toBe(
    'public, max-age=31536000, immutable',
  )
  expect(got.headers.get('ETag')).toBe(`"${DIGEST}"`)
  const head = await ask(`/sha256/${DIGEST}`, 'HEAD')
  expect(head.status).toBe(StatusCodes.OK)
  expect(head.headers.get('Content-Length')).toBe(String(BYTES.byteLength))
  expect(await head.text()).toBe('')
})

test('nothing but a lowercase digest path is served', async () => {
  expect((await ask(`/sha256/${DIGEST}`)).status).toBe(StatusCodes.NOT_FOUND)
  expect((await ask(`/sha256/${DIGEST}`, 'HEAD')).status).toBe(
    StatusCodes.NOT_FOUND,
  )
  bucket.objects.set(`sha256/${DIGEST}`, BYTES)
  for (const path of [
    '/',
    `/sha256/${DIGEST.toUpperCase()}`,
    `/sha256/${DIGEST}/`,
    `/sha256/${DIGEST.slice(1)}`,
    `/sha512/${DIGEST}`,
    `/inputs/sha256/${DIGEST}`,
  ]) {
    expect((await ask(path)).status).toBe(StatusCodes.NOT_FOUND)
  }
  for (const method of ['POST', 'DELETE', 'PATCH']) {
    const refused = await ask(`/sha256/${DIGEST}`, method)
    expect(refused.status).toBe(StatusCodes.METHOD_NOT_ALLOWED)
    expect(refused.headers.get('Allow')).toBe('GET, HEAD, PUT')
  }
  expect(bucket.objects.size).toBe(1)
})

test('bytes that do not hash to their name are refused and never kept', async () => {
  const other = new TextEncoder().encode('other bytes of the same name')
  expect((await put(other)).status).toBe(StatusCodes.BAD_REQUEST)
  expect(bucket.objects.size).toBe(0)
  expect((await ask(`/sha256/${DIGEST}`)).status).toBe(StatusCodes.NOT_FOUND)
})

test('other bytes are removed even where the store does not check the digest itself', async () => {
  const careless = new MemoryBucket()
  careless.put = async (key, value) => {
    careless.objects.set(key, await collect(value))
    return {}
  }
  bucket = careless
  expect((await put(new TextEncoder().encode('other bytes'))).status).toBe(
    StatusCodes.BAD_REQUEST,
  )
  expect(careless.objects.size).toBe(0)
})

test('a write is idempotent: a kept input is answered without writing again', async () => {
  expect((await put(BYTES)).status).toBe(StatusCodes.OK)
  expect((await put(BYTES)).status).toBe(StatusCodes.OK)
  expect(bucket.puts).toBe(1)
})

test('a body over the limit, or longer than it declared, is refused', async () => {
  const declared = await put(BYTES, DIGEST, undefined, {
    'Content-Length': String(MAX_INPUT_BYTES + 1),
  })
  expect(declared.status).toBe(StatusCodes.REQUEST_TOO_LONG)
  expect(bucket.puts).toBe(0)
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(BYTES)
      controller.enqueue(BYTES)
      controller.close()
    },
  })
  const longer = await worker.fetch(
    new Request(`${ORIGIN}/sha256/${DIGEST}`, {
      method: 'PUT',
      body,
      headers: {
        Authorization: `Bearer ${await token()}`,
        'Content-Length': String(BYTES.byteLength),
      },
    }),
    { INPUTS: bucket },
  )
  expect(longer.status).toBe(StatusCodes.REQUEST_TOO_LONG)
  expect(bucket.objects.size).toBe(0)
})

test('a write names its length', async () => {
  const request = new Request(`${ORIGIN}/sha256/${DIGEST}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${await token()}` },
  })
  expect((await worker.fetch(request, { INPUTS: bucket })).status).toBe(
    StatusCodes.LENGTH_REQUIRED,
  )
})

test('a write without a token, or with one that proves nothing, is unauthenticated', async () => {
  const anonymous = await worker.fetch(
    new Request(`${ORIGIN}/sha256/${DIGEST}`, { method: 'PUT', body: BYTES }),
    { INPUTS: bucket },
  )
  expect(anonymous.status).toBe(StatusCodes.UNAUTHORIZED)
  const [header, , signature] = (await token()).split('.')
  const forged = `${header}.${encode({ iss: POLICY.issuer, aud: POLICY.audience, repository: 'hermitbox/hermitbox' })}.${signature}`
  const seconds = Math.floor(now / 1000)
  const unsigned = `${encode({ alg: 'none', kid: KID })}.${encode({ iss: POLICY.issuer })}.`
  const refused = {
    'a forged signature': forged,
    'an unsigned token': unsigned,
    'not a JWT': 'opaque-token',
    'another algorithm': await token({}, { alg: 'HS256' }),
    'an unknown key': await token({}, { kid: 'another-key' }),
    'another issuer': await token({ iss: 'https://issuer.invalid' }),
    'another audience': await token({ aud: 'https://another.invalid' }),
    'no audience': await token({ aud: undefined }),
    'an expired token': await token({ exp: seconds - 2 * MINUTE_S }),
    'a token not valid yet': await token({ nbf: seconds + 2 * MINUTE_S }),
    'a token issued in the future': await token({
      iat: seconds + 2 * MINUTE_S,
    }),
    'a token with no expiry': await token({ exp: undefined }),
  }
  for (const [name, bearer] of Object.entries(refused)) {
    const answer = await put(BYTES, DIGEST, bearer)
    expect({ name, status: answer.status }).toEqual({
      name,
      status: StatusCodes.UNAUTHORIZED,
    })
  }
  expect(bucket.puts).toBe(0)
})

test('only a push or dispatch run of main of hermitbox/hermitbox may write', async () => {
  const forbidden = {
    'a fork': { repository: 'someone/hermitbox' },
    'another branch': { ref: 'refs/heads/feature' },
    'a tag': { ref: 'refs/tags/v1.0.0' },
    'a pull request': { event_name: 'pull_request', ref: 'refs/pull/1/merge' },
    'a pull request target run of main': { event_name: 'pull_request_target' },
    'a schedule': { event_name: 'schedule' },
  }
  for (const [name, claims] of Object.entries(forbidden)) {
    const answer = await put(BYTES, DIGEST, await token(claims))
    expect({ name, status: answer.status }).toEqual({
      name,
      status: StatusCodes.FORBIDDEN,
    })
  }
  expect(bucket.puts).toBe(0)
  expect(
    (await put(BYTES, DIGEST, await token({ event_name: 'workflow_dispatch' })))
      .status,
  ).toBe(StatusCodes.OK)
})

test('a small clock difference is allowed', async () => {
  const seconds = Math.floor(now / 1000)
  const skewed = await token({
    iat: seconds + 30,
    nbf: seconds + 30,
    exp: seconds - 30,
  })
  expect((await put(BYTES, DIGEST, skewed)).status).toBe(StatusCodes.OK)
})

test('the key set is kept, and fetched again only when stale or for an unknown key', async () => {
  await put(BYTES)
  await put(BYTES)
  expect(fetched).toEqual([POLICY.jwks])
  await put(BYTES, DIGEST, await token({}, { kid: 'rotated-key' }))
  expect(fetched).toHaveLength(1)
  now += 2 * MINUTE_MS
  setSystemTime(now)
  await put(BYTES, DIGEST, await token({}, { kid: 'rotated-key' }))
  expect(fetched).toHaveLength(2)
  now += 11 * MINUTE_MS
  setSystemTime(now)
  await put(BYTES)
  expect(fetched).toHaveLength(3)
})

test('trusted main runs exchange OIDC for a session token and write sccache, while forks and PRs only read', async () => {
  const sccacheBucket = new MemoryBucket()
  const buildsBucket = new MemoryBucket()
  const sessionKey = 'test-session-secret-key-32-bytes-minimum'
  const env = {
    INPUTS: bucket,
    SCCACHE: sccacheBucket,
    BUILDS: buildsBucket,
    SESSION_KEY: sessionKey,
  }
  // Fork PR cannot mint a token.
  const denied = await worker.fetch(
    new Request(`${ORIGIN}/token`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await token({ repository: 'someone/hermitbox' })}`,
      },
    }),
    env,
  )
  expect(denied.status).toBe(StatusCodes.FORBIDDEN)

  // PR event cannot mint a token.
  const deniedPr = await worker.fetch(
    new Request(`${ORIGIN}/token`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await token({ event_name: 'pull_request', ref: 'refs/pull/9/merge' })}`,
      },
    }),
    env,
  )
  expect(deniedPr.status).toBe(StatusCodes.FORBIDDEN)

  // Trusted main push for hermitbox/hermitbox mints a 2-hour session token.
  const minted = await worker.fetch(
    new Request(`${ORIGIN}/token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await token()}` },
    }),
    env,
  )
  expect(minted.status).toBe(StatusCodes.OK)
  const { token: sessionToken, repository } = (await minted.json()) as {
    token: string
    repository: string
  }
  expect(repository).toBe('hermitbox/hermitbox')

  // WebDAV PROPFIND on root directory returns 207 with collection and getlastmodified (required by opendal).
  const propfindRoot = await worker.fetch(
    new Request(`${ORIGIN}/sccache/hermitbox/`, { method: 'PROPFIND' }),
    env,
  )
  expect(propfindRoot.status).toBe(StatusCodes.MULTI_STATUS)
  const rootXml = await propfindRoot.text()
  expect(rootXml).toContain('<D:collection/>')
  expect(rootXml).toContain('<D:getlastmodified>')

  // Session writes to hermitbox sccache, readable anonymously (for PRs and forks).
  const putRes = await worker.fetch(
    new Request(`${ORIGIN}/sccache/hermitbox/a/b/obj123`, {
      method: 'PUT',
      body: BYTES,
      headers: {
        Authorization: `Bearer ${sessionToken}`,
        'Content-Length': String(BYTES.byteLength),
      },
    }),
    env,
  )
  expect(putRes.status).toBe(StatusCodes.CREATED)

  const getRes = await worker.fetch(
    new Request(`${ORIGIN}/sccache/hermitbox/a/b/obj123`),
    env,
  )
  expect(getRes.status).toBe(StatusCodes.OK)
  expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(BYTES)

  const propfindObj = await worker.fetch(
    new Request(`${ORIGIN}/sccache/hermitbox/a/b/obj123`, {
      method: 'PROPFIND',
    }),
    env,
  )
  expect(propfindObj.status).toBe(StatusCodes.MULTI_STATUS)
  expect(await propfindObj.text()).toContain(
    `<D:getcontentlength>${BYTES.byteLength}</D:getcontentlength>`,
  )

  // Cross-repo isolation: hermitbox session cannot write desktop's sccache.
  const cross = await worker.fetch(
    new Request(`${ORIGIN}/sccache/desktop/a/b/obj123`, {
      method: 'PUT',
      body: BYTES,
      headers: { Authorization: `Bearer ${sessionToken}` },
    }),
    env,
  )
  expect(cross.status).toBe(StatusCodes.FORBIDDEN)

  // Desktop main push can mint its own session and write desktop sccache.
  const desktopMinted = await worker.fetch(
    new Request(`${ORIGIN}/token`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await token({ repository: 'hermitbox/desktop', event_name: 'schedule' })}`,
      },
    }),
    env,
  )
  expect(desktopMinted.status).toBe(StatusCodes.OK)
  const desktopSession = ((await desktopMinted.json()) as { token: string })
    .token
  const desktopPut = await worker.fetch(
    new Request(`${ORIGIN}/sccache/desktop/c/d/obj456`, {
      method: 'PUT',
      body: BYTES,
      headers: { Authorization: `Bearer ${desktopSession}` },
    }),
    env,
  )
  expect(desktopPut.status).toBe(StatusCodes.CREATED)

  // Path traversal is refused.
  expect(
    (
      await worker.fetch(
        new Request(`${ORIGIN}/sccache/hermitbox/a/..%2Fb`, {
          method: 'PUT',
          body: BYTES,
          headers: { Authorization: `Bearer ${sessionToken}` },
        }),
        env,
      )
    ).status,
  ).toBe(StatusCodes.NOT_FOUND)
})

test('content-addressed build chunks and manifests verify digests and restrict writes to hermitbox main', async () => {
  const buildsBucket = new MemoryBucket()
  const sessionKey = 'test-session-secret-key-32-bytes-minimum'
  const env = {
    INPUTS: bucket,
    SCCACHE: new MemoryBucket(),
    BUILDS: buildsBucket,
    SESSION_KEY: sessionKey,
  }
  const session = (
    (await (
      await worker.fetch(
        new Request(`${ORIGIN}/token`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${await token()}` },
        }),
        env,
      )
    ).json()) as { token: string }
  ).token

  // Chunk upload verifies SHA-256.
  const chunkOk = await worker.fetch(
    new Request(`${ORIGIN}/builds/chunks/${DIGEST}`, {
      method: 'PUT',
      body: BYTES,
      headers: {
        Authorization: `Bearer ${session}`,
        'Content-Length': String(BYTES.byteLength),
      },
    }),
    env,
  )
  expect(chunkOk.status).toBe(StatusCodes.OK)

  const chunkBad = await worker.fetch(
    new Request(`${ORIGIN}/builds/chunks/${'0'.repeat(64)}`, {
      method: 'PUT',
      body: BYTES,
      headers: {
        Authorization: `Bearer ${session}`,
        'Content-Length': String(BYTES.byteLength),
      },
    }),
    env,
  )
  expect(chunkBad.status).toBe(StatusCodes.BAD_REQUEST)

  // Manifest validates schema and inputHash match across every allowed build cache kind.
  const inputHash = 'f'.repeat(64)
  for (const kind of [
    'process-tools',
    'process-tools-sources',
    'vm-artifacts',
    'vm-upstream',
    'debug-daemon',
    'template-images',
    'host-bundle',
  ]) {
    const manifest = {
      version: 1,
      kind,
      inputHash,
      files: [
        {
          name: 'hermitbox-vm-linux-x64.tar.gz',
          sha256: DIGEST,
          bytes: BYTES.byteLength,
          chunks: [{ sha256: DIGEST, bytes: BYTES.byteLength }],
        },
      ],
    }
    const manifestPut = await worker.fetch(
      new Request(`${ORIGIN}/builds/manifests/${kind}/${inputHash}.json`, {
        method: 'PUT',
        body: JSON.stringify(manifest),
        headers: { Authorization: `Bearer ${session}` },
      }),
      env,
    )
    expect(manifestPut.status, kind).toBe(StatusCodes.OK)

    const manifestGet = await worker.fetch(
      new Request(`${ORIGIN}/builds/manifests/${kind}/${inputHash}.json`),
      env,
    )
    expect(manifestGet.status, kind).toBe(StatusCodes.OK)
    expect(await manifestGet.json()).toEqual(manifest)
  }

  const manifest = {
    version: 1,
    kind: 'vm-artifacts',
    inputHash,
    files: [
      {
        name: 'hermitbox-vm-linux-x64.tar.gz',
        sha256: DIGEST,
        bytes: BYTES.byteLength,
        chunks: [{ sha256: DIGEST, bytes: BYTES.byteLength }],
      },
    ],
  }
  const unknownKind = await worker.fetch(
    new Request(`${ORIGIN}/builds/manifests/unknown-kind/${inputHash}.json`, {
      method: 'PUT',
      body: JSON.stringify({ ...manifest, kind: 'unknown-kind' }),
      headers: { Authorization: `Bearer ${session}` },
    }),
    env,
  )
  expect(unknownKind.status).toBe(StatusCodes.NOT_FOUND)

  // Desktop token cannot write hermitbox build manifests.
  const desktopSession = (
    (await (
      await worker.fetch(
        new Request(`${ORIGIN}/token`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${await token({ repository: 'hermitbox/desktop' })}`,
          },
        }),
        env,
      )
    ).json()) as { token: string }
  ).token
  const forbidden = await worker.fetch(
    new Request(`${ORIGIN}/builds/manifests/vm-artifacts/${inputHash}.json`, {
      method: 'PUT',
      body: JSON.stringify(manifest),
      headers: { Authorization: `Bearer ${desktopSession}` },
    }),
    env,
  )
  expect(forbidden.status).toBe(StatusCodes.FORBIDDEN)

  // workflow_run cannot mint a cache write session; release.yml verifies immutable attestations instead.
  const releaseSession = await worker.fetch(
    new Request(`${ORIGIN}/token`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await token({ event_name: 'workflow_run', ref: 'refs/heads/main' })}`,
      },
    }),
    env,
  )
  expect(releaseSession.status).toBe(StatusCodes.FORBIDDEN)
})

test('build manifests are write-once and preserve existing bytes on races', async () => {
  const buildsBucket = new MemoryBucket()
  const sessionKey = 'test-session-secret-key-32-bytes-minimum'
  const env = {
    INPUTS: bucket,
    SCCACHE: new MemoryBucket(),
    BUILDS: buildsBucket,
    SESSION_KEY: sessionKey,
  }
  const session = (
    (await (
      await worker.fetch(
        new Request(`${ORIGIN}/token`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${await token()}` },
        }),
        env,
      )
    ).json()) as { token: string }
  ).token

  const inputHash = 'a'.repeat(64)
  const makeManifest = (bytesLength: number, digestChar: string) => ({
    version: 1,
    kind: 'process-tools',
    inputHash,
    files: [
      {
        name: 'hermitbox-process-tools-linux-x64.tar.gz',
        sha256: digestChar.repeat(64),
        bytes: bytesLength,
        chunks: [{ sha256: digestChar.repeat(64), bytes: bytesLength }],
      },
    ],
  })

  const first = makeManifest(921170250, '1')
  const second = makeManifest(921169620, '2')
  const path = `${ORIGIN}/builds/manifests/process-tools/${inputHash}.json`

  const initialPut = await worker.fetch(
    new Request(path, {
      method: 'PUT',
      body: JSON.stringify(first),
      headers: {
        Authorization: `Bearer ${session}`,
        'If-None-Match': '*',
      },
    }),
    env,
  )
  expect(initialPut.status).toBe(StatusCodes.OK)

  const repeatWithPrecondition = await worker.fetch(
    new Request(path, {
      method: 'PUT',
      body: JSON.stringify(second),
      headers: {
        Authorization: `Bearer ${session}`,
        'If-None-Match': '*',
      },
    }),
    env,
  )
  expect(repeatWithPrecondition.status).toBe(StatusCodes.PRECONDITION_FAILED)

  const repeatWithoutPrecondition = await worker.fetch(
    new Request(path, {
      method: 'PUT',
      body: JSON.stringify(second),
      headers: { Authorization: `Bearer ${session}` },
    }),
    env,
  )
  expect(repeatWithoutPrecondition.status).toBe(StatusCodes.CONFLICT)

  const badOnExisting = await worker.fetch(
    new Request(path, {
      method: 'PUT',
      body: JSON.stringify({ ...second, version: 999 }),
      headers: {
        Authorization: `Bearer ${session}`,
        'If-None-Match': '*',
      },
    }),
    env,
  )
  expect(badOnExisting.status).toBe(StatusCodes.BAD_REQUEST)

  const unauthOnExisting = await worker.fetch(
    new Request(path, {
      method: 'PUT',
      body: JSON.stringify(second),
      headers: { 'If-None-Match': '*' },
    }),
    env,
  )
  expect(unauthOnExisting.status).toBe(StatusCodes.UNAUTHORIZED)

  const stored = await worker.fetch(new Request(path), env)
  expect(stored.status).toBe(StatusCodes.OK)
  expect(await stored.json()).toEqual(first)

  // Simultaneous race: head returns null, then another writer commits before put.
  const raceHash = 'b'.repeat(64)
  const racePath = `${ORIGIN}/builds/manifests/process-tools/${raceHash}.json`
  const raceWinner = { ...makeManifest(111, '3'), inputHash: raceHash }
  const raceLoser = makeManifest(222, '4')
  const raceWinnerBytes = new TextEncoder().encode(JSON.stringify(raceWinner))
  buildsBucket.afterHeadMiss = (key) => {
    buildsBucket.afterHeadMiss = undefined
    buildsBucket.objects.set(key, raceWinnerBytes)
  }

  const racePrecondition = await worker.fetch(
    new Request(racePath, {
      method: 'PUT',
      body: JSON.stringify({ ...raceLoser, inputHash: raceHash }),
      headers: {
        Authorization: `Bearer ${session}`,
        'If-None-Match': '*',
      },
    }),
    env,
  )
  expect(racePrecondition.status).toBe(StatusCodes.PRECONDITION_FAILED)

  const raceConflictHash = 'c'.repeat(64)
  buildsBucket.afterHeadMiss = (key) => {
    buildsBucket.afterHeadMiss = undefined
    buildsBucket.objects.set(
      key,
      new TextEncoder().encode(
        JSON.stringify({ ...raceWinner, inputHash: raceConflictHash }),
      ),
    )
  }
  const raceConflict = await worker.fetch(
    new Request(
      `${ORIGIN}/builds/manifests/process-tools/${raceConflictHash}.json`,
      {
        method: 'PUT',
        body: JSON.stringify({ ...raceLoser, inputHash: raceConflictHash }),
        headers: { Authorization: `Bearer ${session}` },
      },
    ),
    env,
  )
  expect(raceConflict.status).toBe(StatusCodes.CONFLICT)

  const winnerAfterRace = await worker.fetch(new Request(racePath), env)
  expect(winnerAfterRace.status).toBe(StatusCodes.OK)
  expect(await winnerAfterRace.json()).toEqual(raceWinner)
})
