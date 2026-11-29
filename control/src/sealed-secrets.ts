// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Sandbox secrets at rest: a versioned AES-256-GCM envelope whose authenticated data binds the
 * purpose, the record type, the owning project and the record's id, so a sealed value opens only
 * where it was sealed. Keys form a ring by ID: the first seals, every one opens.
 *
 * Not for sending: control opens the secrets when it builds a node's request, which is unchanged.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from 'node:crypto'

const VERSION = 1
const ALGORITHM = 'A256GCM'
const PURPOSE = 'hermitbox-sandbox-secrets'
/** AES-256 takes a 32-byte key; GCM a 96-bit nonce and, in full, a 128-bit tag (NIST SP 800-38D). */
const KEY_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16
/** The key read when no ring is configured, derived as the mount credentials' key is. */
const DERIVED_KEY_ID = 'seal'

export type SealedRecord = 'sandbox' | 'snapshot' | 'template'
export interface SealedAt {
  record: SealedRecord
  owner: string
  id: string
}
export interface SealedSecrets {
  v: typeof VERSION
  alg: typeof ALGORITHM
  kid: string
  iv: string
  /** Ciphertext then tag, base64url. */
  data: string
}
export interface SecretKey {
  id: string
  key: Buffer
}

/** A fresh `id:key` ring entry, for a preset's owner-only configuration. */
export function newSecretKey(): string {
  return `${randomBytes(4).toString('hex')}:${randomBytes(KEY_BYTES).toString('base64url')}`
}

/** A ring from `HERMITBOX_SECRET_KEYS` (`id:key,…`, the sealing key first) and the derived reader key. */
export function keyRing(text = '', sealKey?: string): SecretKey[] {
  const ring = text
    .split(',')
    .filter(Boolean)
    .map((entry) => {
      const [id, encoded, ...rest] = entry.trim().split(':')
      const key = Buffer.from(encoded ?? '', 'base64url')
      if (!id || rest.length || key.length !== KEY_BYTES)
        throw new Error(
          'HERMITBOX_SECRET_KEYS is id:key pairs of 32 base64url bytes',
        )
      return { id, key }
    })
  if (
    sealKey &&
    sealKey.length >= KEY_BYTES &&
    !ring.some((entry) => entry.id === DERIVED_KEY_ID)
  )
    ring.push({
      id: DERIVED_KEY_ID,
      key: createHash('sha256')
        .update(`${PURPOSE}-v${VERSION}\0`)
        .update(sealKey)
        .digest(),
    })
  if (new Set(ring.map((entry) => entry.id)).size !== ring.length)
    throw new Error('HERMITBOX_SECRET_KEYS repeats a key ID')
  return ring
}

/** A record whose stored secrets don't open here: an earlier format, another key or another record. */
export class UnreadableSecrets extends Error {}

/**
 * The key of every keyed digest a record keeps, from a deployment secret that rotating the sealing
 * ring leaves alone, so a digest stored before a rotation still matches after it.
 */
export function digestKey(deploymentSecret: string): Buffer {
  return createHmac('sha256', deploymentSecret)
    .update(`${PURPOSE}-digest-v${VERSION}`)
    .digest()
}
/** A digest key of this process's own, where no deployment secret is given: a restart resends once. */
export const freshDigestKey = () => randomBytes(KEY_BYTES)
/** A versioned keyed digest of `text`, which a stored fingerprint keeps in place of a plain hash. */
export function keyedDigest(key: Buffer, text: string): string {
  return `v${VERSION}:${createHmac('sha256', key).update(text).digest('base64url')}`
}
const empty = (value: unknown) =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !Object.keys(value).length

export class SecretSeal {
  readonly #ring: ReadonlyMap<string, Buffer>
  readonly #sealing: SecretKey
  readonly #digestKey: Buffer
  constructor(ring: readonly SecretKey[], digest: Buffer) {
    const [first] = ring
    if (!first) throw new Error('No key seals sandbox secrets')
    this.#sealing = first
    this.#ring = new Map(ring.map((entry) => [entry.id, entry.key]))
    this.#digestKey = digest
  }
  static #aad(at: SealedAt, kid: string) {
    return Buffer.from(
      JSON.stringify([
        PURPOSE,
        VERSION,
        ALGORITHM,
        kid,
        at.record,
        at.owner,
        at.id,
      ]),
    )
  }
  seal(at: SealedAt, secrets: Readonly<Record<string, string>>): SealedSecrets {
    const { id: kid, key } = this.#sealing,
      iv = randomBytes(NONCE_BYTES),
      cipher = createCipheriv('aes-256-gcm', key, iv, {
        authTagLength: TAG_BYTES,
      })
    cipher.setAAD(SecretSeal.#aad(at, kid))
    const data = Buffer.concat([
      cipher.update(JSON.stringify(secrets)),
      cipher.final(),
      cipher.getAuthTag(),
    ])
    return {
      v: VERSION,
      alg: ALGORITHM,
      kid,
      iv: iv.toString('base64url'),
      data: data.toString('base64url'),
    }
  }
  /** The secrets sealed for `at`, or `UnreadableSecrets` for anything else, plaintext included. */
  open(at: SealedAt, sealed: SealedSecrets): Record<string, string> {
    const key = this.#ring.get(sealed.kid)
    if (sealed.v !== VERSION || sealed.alg !== ALGORITHM || !key)
      throw new UnreadableSecrets(
        'Sealed secrets use an unknown format, algorithm or key',
      )
    try {
      const data = Buffer.from(sealed.data, 'base64url'),
        decipher = createDecipheriv(
          'aes-256-gcm',
          key,
          Buffer.from(sealed.iv, 'base64url'),
          {
            authTagLength: TAG_BYTES,
          },
        )
      decipher.setAAD(SecretSeal.#aad(at, sealed.kid))
      decipher.setAuthTag(data.subarray(data.length - TAG_BYTES))
      const text = Buffer.concat([
        decipher.update(data.subarray(0, data.length - TAG_BYTES)),
        decipher.final(),
      ])
      return JSON.parse(text.toString()) as Record<string, string>
    } catch {
      throw new UnreadableSecrets('Sealed secrets do not open for this record')
    }
  }
  /** A keyed digest of secrets for a stored request fingerprint; a ring rotation leaves it alone. */
  digest(secrets: Readonly<Record<string, string>>): string {
    const entries = Object.entries(secrets).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )
    return keyedDigest(this.#digestKey, JSON.stringify(entries))
  }
  /** `spec` as stored: its secrets, where it has any, sealed for `at`; none is an empty `{}`. */
  stored<T extends { secrets?: Readonly<Record<string, string>> }>(
    at: SealedAt,
    spec: T,
  ) {
    if (spec.secrets === undefined || empty(spec.secrets)) return spec
    return { ...spec, secrets: this.seal(at, spec.secrets) }
  }
  /** A stored spec with its secrets opened for `at`; an empty `{}` holds none. */
  opened<T extends object>(at: SealedAt, spec: T): T {
    if (!('secrets' in spec) || spec.secrets == null || empty(spec.secrets))
      return spec
    return { ...spec, secrets: this.open(at, spec.secrets as SealedSecrets) }
  }
}
