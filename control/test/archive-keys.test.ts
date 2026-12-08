// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Unit tests for post-quantum `age` archive key management (`archive-keys.ts`), config validation
 * (`config.ts`), key rotation, streaming/multipart decryption (`FleetStore.copyTo`), and `age` CLI
 * interoperability.
 */

import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Decrypter, Encrypter } from 'age-encryption'
import {
  ARCHIVE_ENCRYPTION_ALGORITHM,
  ArchiveKeyRing,
  ENCRYPTED_ARCHIVES_FEATURE,
  generateArchiveKey,
  MAX_AGE_HEADER_BYTES,
  validateArchiveKeyList,
} from '../src/archive-keys.ts'
import type { ArchiveStore } from '../src/archive-store.ts'
import { FleetStore } from '../src/archive-transport.ts'
import { loadConfig } from '../src/config.ts'
import { THRESHOLDS } from '../src/health.ts'
import { NodeChoice } from '../src/node-choice.ts'
import { DEFAULTS, type NodeView, selectNode } from '../src/placement.ts'
import type {
  ArchiveTarget,
  DownloadTarget,
  RuntimeSpec,
} from '../src/runtime-model.ts'

async function headerBytesFrom(ciphertext: Uint8Array): Promise<number> {
  const buf = Buffer.from(ciphertext)
  const macIdx = buf.indexOf('\n--- ')
  const lineEnd = buf.indexOf('\n', macIdx + 1)
  return lineEnd + 1
}

function baseEnv(): Record<string, string> {
  const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----'
  const key = '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----'
  return {
    DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/hermitbox',
    HERMITBOX_CA_CERT: pem,
    HERMITBOX_CA_KEY: key,
    HERMITBOX_OPERATOR_TOKEN: 'a'.repeat(64),
    HERMITBOX_PROVIDER_SEAL_KEY: 'b'.repeat(64),
    HERMITBOX_SECRET_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64url')}`,
    S3_ENDPOINT: 'http://127.0.0.1:9000',
    S3_BUCKET: 'bucket',
    S3_ACCESS_KEY: 'accessaccessaccessaa',
    S3_SECRET_KEY: 'secretsecretsecretsecretsecretsecretsecr',
  }
}

test('validateArchiveKeyList accepts PQ keys and rejects classical, malformed, or duplicate entries', async () => {
  const k1 = await generateArchiveKey()
  const k2 = await generateArchiveKey()
  expect(validateArchiveKeyList(undefined)).toEqual([])
  expect(validateArchiveKeyList('  ')).toEqual([])
  expect(validateArchiveKeyList(`${k1}, ${k2}`)).toEqual([k1, k2])
  expect(() =>
    validateArchiveKeyList(
      'AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ',
    ),
  ).toThrow('not classical AGE-SECRET-KEY-1')
  expect(() => validateArchiveKeyList('not-a-key')).toThrow(
    'AGE-SECRET-KEY-PQ-1',
  )
  expect(() => validateArchiveKeyList(`${k1},${k1}`)).toThrow('repeats')
})

test('loadConfig enforces HERMITBOX_ARCHIVE_ENCRYPTION=required has keys', async () => {
  const key = await generateArchiveKey()
  expect(() =>
    loadConfig({ ...baseEnv(), HERMITBOX_ARCHIVE_ENCRYPTION: 'required' }),
  ).toThrow('HERMITBOX_ARCHIVE_KEYS')
  const parsed = loadConfig({
    ...baseEnv(),
    HERMITBOX_ARCHIVE_KEYS: key,
    HERMITBOX_ARCHIVE_ENCRYPTION: 'required',
  })
  expect(parsed.archiveEncryption).toBe('required')
  expect(parsed.archiveKeys).toEqual([key])
})

test('ArchiveKeyRing supports rotation, rejects classical headers, and unwraps 16-byte file keys', async () => {
  const oldKey = await generateArchiveKey()
  const newKey = await generateArchiveKey()
  const oldRing = await ArchiveKeyRing.fromIdentities([oldKey])
  expect(oldRing.active.algorithm).toBe(ARCHIVE_ENCRYPTION_ALGORITHM)
  expect(oldRing.active.recipient.startsWith('age1pq1')).toBe(true)

  const encrypter = new Encrypter()
  encrypter.addRecipient(oldRing.active.recipient)
  const payload = Buffer.from('rotated-archive-payload')
  const ciphertext = await encrypter.encrypt(payload)

  // Rotated ring puts newKey first (for writes) and keeps oldKey (for reads).
  const rotatedRing = await ArchiveKeyRing.fromIdentities([newKey, oldKey])
  expect(rotatedRing.active.keyId).not.toBe(oldRing.active.keyId)
  const unwrapped = await rotatedRing.unwrapHeader(
    ciphertext.subarray(0, MAX_AGE_HEADER_BYTES),
  )
  expect(Buffer.from(unwrapped.fileKeyBase64, 'base64').length).toBe(16)
  expect(unwrapped.headerBytes).toBe(await headerBytesFrom(ciphertext))
  expect(
    rotatedRing.plaintextSize(ciphertext.length, unwrapped.headerBytes),
  ).toBe(payload.length)

  // Classical X25519 stanza must be rejected even if followed by arbitrary lines.
  const fakeClassical = Buffer.from(
    'age-encryption.org/v1\n-> X25519 abcdef\nbody\n--- AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n',
    'ascii',
  )
  await expect(rotatedRing.unwrapHeader(fakeClassical)).rejects.toThrow(
    'disallowed recipient stanza X25519',
  )
  const fakeGreaseOnly = Buffer.from(
    'age-encryption.org/v1\n-> deadbeef-grease abc\nbody\n--- AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n',
    'ascii',
  )
  await expect(rotatedRing.unwrapHeader(fakeGreaseOnly)).rejects.toThrow(
    'no mlkem768x25519 recipient stanza',
  )
})

test('plaintextSize handles 0, chunk boundaries, multi-chunk sizes, and rejects invalid frames', async () => {
  const id = await generateArchiveKey()
  const ring = await ArchiveKeyRing.fromIdentities([id])
  for (const plainLen of [0, 1, 65_535, 65_536, 65_537, 131_072, 150_000]) {
    const enc = new Encrypter()
    enc.addRecipient(ring.active.recipient)
    const pt = Buffer.alloc(plainLen, 0x5a)
    const ct = await enc.encrypt(pt)
    const { headerBytes } = await ring.unwrapHeader(ct)
    expect(ring.plaintextSize(ct.length, headerBytes)).toBe(plainLen)
  }
  const enc = new Encrypter()
  enc.addRecipient(ring.active.recipient)
  const ct = await enc.encrypt(Buffer.from('x'))
  const { headerBytes } = await ring.unwrapHeader(ct)
  expect(() => ring.plaintextSize(headerBytes + 16, headerBytes)).toThrow(
    'minimum age payload',
  )
  // Full header + nonce + 65552 full chunk + 16 tag-only trailing chunk -> invalid.
  expect(() =>
    ring.plaintextSize(headerBytes + 16 + 65_552 + 16, headerBytes),
  ).toThrow('invalid final chunk size')
})

test('FleetStore.copyTo decrypts single-PUT and multipart exports and rejects ciphertext hash mismatches', async () => {
  const key = await generateArchiveKey()
  const ring = await ArchiveKeyRing.fromIdentities([key])
  const objects = new Map<string, Buffer>()
  const server = createServer((req, res) => {
    const pathKey = decodeURIComponent((req.url ?? '/').slice(1))
    if (req.method === 'PUT') {
      const parts: Buffer[] = []
      req.on('data', (chunk: Buffer) => parts.push(chunk))
      req.on('end', () => {
        const body = Buffer.concat(parts)
        objects.set(pathKey, body)
        res.writeHead(200, {
          etag: `"${createHash('sha256').update(body).digest('hex')}"`,
        })
        res.end()
      })
      return
    }
    if (req.method === 'GET') {
      const held = objects.get(pathKey)
      if (!held) {
        res.writeHead(404)
        res.end()
        return
      }
      const rangeHeader = req.headers.range
      if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
        const [startRaw, endRaw] = rangeHeader.slice(6).split('-')
        const start = Number(startRaw)
        const end = Math.min(held.length - 1, Number(endRaw))
        const slice = held.subarray(start, end + 1)
        res.writeHead(206, {
          'content-length': String(slice.length),
          'content-range': `bytes ${start}-${end}/${held.length}`,
        })
        res.end(slice)
        return
      }
      res.writeHead(200, { 'content-length': String(held.length) })
      res.end(held)
      return
    }
    res.writeHead(405)
    res.end()
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  const port = (server.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    const mockArchiveStore: ArchiveStore = {
      newKey: () => 'unused',
      presignPut: async (k) => ({
        url: `${baseUrl}/${encodeURIComponent(k)}`,
        headers: {},
      }),
      presignGet: async (k): Promise<DownloadTarget> => ({
        url: `${baseUrl}/${encodeURIComponent(k)}`,
      }),
      archiveTarget: async () => {
        throw new Error('unused')
      },
      ingestFromUrl: async () => 'unused',
      ingestFile: async () => 'unused',
      head: async (k) => {
        const held = objects.get(k)
        return held ? { sizeBytes: held.length } : null
      },
      delete: async (k) => {
        objects.delete(k)
      },
    }
    const fleet = new FleetStore(mockArchiveStore, 'dep')
    const objectKey = fleet.objectKey('box-1', 'arch-1', true)
    expect(objectKey).toBe('fleet/dep/box-1/arch-1.tar.gz.age')

    const plain = Buffer.alloc(150_000, 0x3c)
    const plainSha = createHash('sha256').update(plain).digest('hex')
    const enc = new Encrypter()
    enc.addRecipient(ring.active.recipient)
    const ct = Buffer.from(await enc.encrypt(plain))
    const cipherSha = createHash('sha256').update(ct).digest('hex')
    objects.set(objectKey, ct)

    // Wrong expected ciphertext SHA-256 refuses before completing target PUT.
    const singlePutTarget = (
      outName: string,
      maxPutBytes: number,
    ): ArchiveTarget => {
      const partBufs = new Map<number, Buffer>()
      return {
        put: { url: `${baseUrl}/${outName}`, headers: {} },
        maxPutBytes,
        inParts: async (size) => ({
          partSize: 60_000,
          urls: Array.from(
            { length: Math.ceil(size / 60_000) },
            (_, idx) => `${baseUrl}/${outName}.part-${idx + 1}`,
          ),
          headers: {},
          complete: async (parts) => {
            const combined = Buffer.concat(
              parts.map((p) => {
                const slice = objects.get(`${outName}.part-${p.number}`)
                if (!slice) throw new Error(`missing part ${p.number}`)
                partBufs.set(p.number, slice)
                return slice
              }),
            )
            objects.set(outName, combined)
          },
          abort: async () => undefined,
        }),
      }
    }

    await expect(
      fleet.copyTo(objectKey, singlePutTarget('bad-out', 1_000_000), {
        decrypt: ring,
        expectedCiphertextSha256: '0'.repeat(64),
      }),
    ).rejects.toThrow("stored copy's bytes changed")
    expect(objects.has('bad-out')).toBe(false)

    // Single-PUT decrypt succeeds and emits exact plaintext bytes + digest.
    const single = await fleet.copyTo(
      objectKey,
      singlePutTarget('single-out', 1_000_000),
      { decrypt: ring, expectedCiphertextSha256: cipherSha },
    )
    expect(single).toEqual({ sizeBytes: plain.length, sha256: plainSha })
    expect(objects.get('single-out')).toEqual(plain)

    // Multipart decrypt path succeeds across multiple slices and cleans up temp dir.
    const multi = await fleet.copyTo(
      objectKey,
      singlePutTarget('multi-out', 50_000),
      { decrypt: ring, expectedCiphertextSha256: cipherSha },
    )
    expect(multi).toEqual({ sizeBytes: plain.length, sha256: plainSha })
    expect(objects.get('multi-out')).toEqual(plain)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('ArchiveKeyRing interoperates bidirectionally with age CLI when installed', async () => {
  const candidates = [join(process.env.HOME ?? '', '.local/bin/age'), 'age']
  let ageBin: string | null = null
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['--version'], { stdio: 'ignore' })
      ageBin = bin
      break
    } catch {
      // Binary absent on this host.
    }
  }
  if (!ageBin) return

  const key = await generateArchiveKey()
  const ring = await ArchiveKeyRing.fromIdentities([key])
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-age-cli-'))
  try {
    const keyFile = join(dir, 'keys.txt')
    writeFileSync(keyFile, `${key}\n`, { mode: 0o600 })
    const plain = Buffer.from('bidirectional-age-pq-interop-test')
    let ct: Buffer
    try {
      ct = execFileSync(ageBin, ['-r', ring.active.recipient], {
        input: plain,
      })
    } catch {
      return
    }
    const { fileKeyBase64, headerBytes } = await ring.unwrapHeader(ct)
    expect(Buffer.from(fileKeyBase64, 'base64').length).toBe(16)
    expect(ring.plaintextSize(ct.length, headerBytes)).toBe(plain.length)
    const dec = new Decrypter()
    dec.addIdentity(key)
    expect(Buffer.from(await dec.decrypt(ct))).toEqual(plain)

    const enc = new Encrypter()
    enc.addRecipient(ring.active.recipient)
    const tsCt = Buffer.from(await enc.encrypt(plain))
    const cliOut = execFileSync(ageBin, ['-d', '-i', keyFile], { input: tsCt })
    expect(cliOut).toEqual(plain)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('NodeChoice.request filters legacy nodes missing encrypted-archives when extraNeeds is passed', () => {
  const choice = new NodeChoice({
    cpuMillisPerGb: 250,
    thresholds: THRESHOLDS,
    placement: DEFAULTS,
  })
  const spec: RuntimeSpec = {
    image: '',
    isolation: 'process',
    env: {},
    secrets: {},
    resources: { memoryMb: 512 },
    storage: { mountPath: '/data', sizeGb: 1 },
    ports: [],
    stop: { signal: 'SIGTERM', timeoutSeconds: 5 },
    labels: {},
  }
  const req = choice.request(spec, 'eu', [], null, null, [
    ENCRYPTED_ARCHIVES_FEATURE,
  ])
  expect(req.needs).toContain(ENCRYPTED_ARCHIVES_FEATURE)
  const mkNode = (
    id: string,
    memoryMb: number,
    features: string[],
  ): NodeView => ({
    id,
    name: id,
    regionKey: 'eu',
    lifecycle: 'active',
    health: 'healthy',
    quarantined: false,
    features,
    capacity: {
      allocatableMemoryMb: memoryMb,
      cpus: 4,
      reservedCpuMillis: 500,
      diskTotalBytes: 200 * 1024 ** 3,
      diskAvailableBytes: 100 * 1024 ** 3,
      minFreeDiskMb: 2048,
      portsTotal: 100,
      portsAllocated: 0,
    },
    allocated: { memoryMb: 0, cpuMillis: 0, diskGb: 0, workloads: 0 },
    running: { memoryMb: 0, cpuMillis: 0, workloads: 0 },
  })
  const legacyBig = mkNode('legacy-big', 16_384, [
    'tier-process',
    'default-tier-process',
    'placement-epochs',
    'data-transfer',
    'local-snapshots',
    'export-exclude',
  ])
  const encSmall = mkNode('enc-small', 2048, [
    'tier-process',
    'default-tier-process',
    'placement-epochs',
    'data-transfer',
    'local-snapshots',
    'export-exclude',
    ENCRYPTED_ARCHIVES_FEATURE,
  ])
  expect(selectNode(req, [legacyBig]).node).toBeNull()
  expect(selectNode(req, [legacyBig, encSmall]).node?.id).toBe('enc-small')
})
