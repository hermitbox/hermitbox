// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Pure unit coverage for mount credential versioned AES-256-GCM envelopes, key rotation and legacy read compatibility. */

import { describe, expect, test } from 'bun:test'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import type { Db } from '../src/database.ts'
import {
  type MountSpec,
  NativeMounts,
  type SealedMounts,
} from '../src/native-mounts.ts'
import {
  keyRing,
  newSecretKey,
  UnreadableSecrets,
} from '../src/sealed-secrets.ts'

const sampleMounts: MountSpec[] = [
  {
    bucket: 's3://fixture/prefix',
    path: '/mnt/data',
    readOnly: false,
    credentials: {
      accessKeyId: 'access-private',
      secretAccessKey: 'secret-private',
      sessionToken: null,
      endpoint: 'http://storage.invalid:9000',
      region: 'test',
    },
  },
]

describe('mount credential envelopes', () => {
  test('seals a versioned AES-256-GCM envelope with key ID, algorithm and purpose/record AAD', () => {
    const firstKey = newSecretKey()
    const ring = keyRing(firstKey)
    const mounts = new NativeMounts({} as Db, ring)
    const sealed = mounts.seal('sb-1', 'proj-1', sampleMounts)
    const envelope = JSON.parse(sealed) as SealedMounts
    expect(envelope.v).toBe(1)
    expect(envelope.alg).toBe('A256GCM')
    expect(envelope.kid).toBe(ring[0]?.id)
    expect(sealed).not.toContain('secret-private')
    expect(mounts.open('sb-1', 'proj-1', sealed)).toEqual(sampleMounts)

    expect(() => mounts.open('sb-2', 'proj-1', sealed)).toThrow(
      UnreadableSecrets,
    )
    expect(() => mounts.open('sb-1', 'proj-2', sealed)).toThrow(
      UnreadableSecrets,
    )
    expect(() =>
      mounts.open('sb-1', 'proj-1', JSON.stringify({ ...envelope, v: 2 })),
    ).toThrow(UnreadableSecrets)
    expect(() =>
      mounts.open(
        'sb-1',
        'proj-1',
        JSON.stringify({ ...envelope, alg: 'CHACHA20' }),
      ),
    ).toThrow(UnreadableSecrets)
    expect(() =>
      mounts.open(
        'sb-1',
        'proj-1',
        JSON.stringify({ ...envelope, kid: 'unknown-kid' }),
      ),
    ).toThrow(UnreadableSecrets)

    const bytes = Buffer.from(envelope.data, 'base64url')
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1
    expect(() =>
      mounts.open(
        'sb-1',
        'proj-1',
        JSON.stringify({ ...envelope, data: bytes.toString('base64url') }),
      ),
    ).toThrow(UnreadableSecrets)
  })

  test('rotates mount sealing keys while reading prior key IDs and pre-envelope legacy rows', () => {
    const k1 = newSecretKey()
    const k2 = newSecretKey()
    const legacySecret = 'legacy-seal-key-with-at-least-thirty-two-bytes'
    const first = new NativeMounts(
      {} as Db,
      keyRing(k1),
      undefined,
      legacySecret,
    )
    const sealedWithK1 = first.seal('sb-1', 'proj-1', sampleMounts)

    // Pre-envelope raw base64(nonce || tag || ciphertext) row using legacy AAD [id, project].
    const legacyKey = createHash('sha256')
      .update('hermitbox-mounts-v1\0')
      .update(legacySecret)
      .digest()
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', legacyKey, nonce, {
      authTagLength: 16,
    })
    cipher.setAAD(Buffer.from(JSON.stringify(['sb-legacy', 'proj-legacy'])))
    const ct = Buffer.concat([
      cipher.update(JSON.stringify(sampleMounts)),
      cipher.final(),
    ])
    const legacyRow = Buffer.concat([nonce, cipher.getAuthTag(), ct]).toString(
      'base64',
    )

    const rotated = new NativeMounts(
      {} as Db,
      keyRing(`${k2},${k1}`),
      undefined,
      legacySecret,
    )
    expect(rotated.open('sb-1', 'proj-1', sealedWithK1)).toEqual(sampleMounts)
    expect(rotated.open('sb-legacy', 'proj-legacy', legacyRow)).toEqual(
      sampleMounts,
    )
    const sealedWithK2 = rotated.seal('sb-1', 'proj-1', sampleMounts)
    const env2 = JSON.parse(sealedWithK2) as SealedMounts
    expect(env2.kid).toBe(keyRing(k2)[0]?.id)
    expect(rotated.open('sb-1', 'proj-1', sealedWithK2)).toEqual(sampleMounts)
    expect(() => first.open('sb-1', 'proj-1', sealedWithK2)).toThrow(
      UnreadableSecrets,
    )
  })
})
