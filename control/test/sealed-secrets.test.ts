// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** The sealed-secrets envelope opens only for the record and owner it was sealed for, by key ID. */
import { describe, expect, test } from 'bun:test'
import {
  digestKey,
  freshDigestKey,
  keyRing,
  newSecretKey,
  SecretSeal,
  UnreadableSecrets,
} from '../src/sealed-secrets.ts'

const secrets = { TOKEN: 'envelope-plaintext' }
const at = { record: 'sandbox', owner: 'project-a', id: 'box-1' } as const
const deployment = digestKey(
  'a-deployment-secret-of-at-least-thirty-two-characters',
)

describe('sealed secrets', () => {
  const seal = new SecretSeal(keyRing(newSecretKey()), deployment)

  test('seals a versioned AES-256-GCM envelope that hides the plaintext', () => {
    const sealed = seal.seal(at, secrets)
    expect(sealed.v).toBe(1)
    expect(sealed.alg).toBe('A256GCM')
    expect(sealed.kid).toBeTruthy()
    expect(JSON.stringify(sealed)).not.toContain('envelope-plaintext')
    expect(seal.open(at, sealed)).toEqual(secrets)
  })

  test('a value moved to another record, record type or owner fails to open', () => {
    const sealed = seal.seal(at, secrets)
    expect(() => seal.open({ ...at, id: 'box-2' }, sealed)).toThrow(
      UnreadableSecrets,
    )
    expect(() => seal.open({ ...at, owner: 'project-b' }, sealed)).toThrow(
      UnreadableSecrets,
    )
    expect(() => seal.open({ ...at, record: 'snapshot' }, sealed)).toThrow(
      UnreadableSecrets,
    )
    expect(() => seal.open({ ...at, record: 'template' }, sealed)).toThrow(
      UnreadableSecrets,
    )
  })

  test('a changed header or ciphertext fails to open', () => {
    const sealed = seal.seal(at, secrets)
    expect(() => seal.open(at, { ...sealed, kid: `${sealed.kid}x` })).toThrow(
      UnreadableSecrets,
    )
    const flipped = Buffer.from(sealed.data, 'base64url')
    flipped[0] = (flipped[0] ?? 0) ^ 1
    expect(() =>
      seal.open(at, { ...sealed, data: flipped.toString('base64url') }),
    ).toThrow(UnreadableSecrets)
  })

  test('an empty map holds no secrets; a plaintext map is an earlier format that does not open', () => {
    expect(seal.stored(at, { image: 'x', secrets: {} })).toEqual({
      image: 'x',
      secrets: {},
    })
    expect(seal.opened(at, { image: 'x', secrets: {} })).toEqual({
      image: 'x',
      secrets: {},
    })
    expect(() => seal.opened(at, { image: 'x', secrets })).toThrow(
      UnreadableSecrets,
    )
    expect(seal.opened(at, seal.stored(at, { image: 'x', secrets }))).toEqual({
      image: 'x',
      secrets,
    })
  })

  test('readers accept every key in the ring by ID; only the first seals', () => {
    const older = newSecretKey()
    const sealedBefore = new SecretSeal(keyRing(older), deployment).seal(
      at,
      secrets,
    )
    const rotated = new SecretSeal(
      keyRing(`${newSecretKey()},${older}`),
      deployment,
    )
    expect(rotated.open(at, sealedBefore)).toEqual(secrets)
    expect(rotated.seal(at, secrets).kid).not.toBe(sealedBefore.kid)
    expect(() => seal.open(at, sealedBefore)).toThrow(UnreadableSecrets)
  })

  test('the keyed digest hides secrets and survives a rotation of the sealing ring', () => {
    expect(seal.digest(secrets)).toBe(seal.digest({ ...secrets }))
    expect(seal.digest(secrets)).not.toBe(seal.digest({ TOKEN: 'other' }))
    expect(seal.digest(secrets)).not.toContain('envelope-plaintext')
    expect(
      new SecretSeal(keyRing(newSecretKey()), deployment).digest(secrets),
    ).toBe(seal.digest(secrets))
    expect(
      new SecretSeal(keyRing(newSecretKey()), freshDigestKey()).digest(secrets),
    ).not.toBe(seal.digest(secrets))
  })
})
