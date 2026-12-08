// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Post-quantum archive key management for control: generates and validates hybrid
 * ML-KEM-768 + X25519 `age` identities (`AGE-SECRET-KEY-PQ-1...`), unwraps per-archive
 * 16-byte `age` file keys for URL restores, computes exact plaintext `.tar.gz` sizes from
 * encrypted object lengths, and decrypts `.tar.gz.age` streams for external exports.
 *
 * Not for object storage HTTP transport (`archive-transport.ts`) or sandbox field envelopes (`sealed-secrets.ts`).
 */

import { createHash } from 'node:crypto'
import {
  Decrypter,
  generateHybridIdentity,
  identityToRecipient,
  type ReadableStreamWithSize,
} from 'age-encryption'
import nodeSchema from '../../openapi/node-reads.openapi.json'

export const ENCRYPTED_ARCHIVES_FEATURE =
  nodeSchema['x-hermitbox-snapshots'].encryptedArchivesFeature
export const ARCHIVE_ENCRYPTION_ALGORITHM =
  nodeSchema['x-hermitbox-snapshots'].encryptionAlgorithm
export const ENCRYPTED_ARCHIVE_FORMAT =
  nodeSchema['x-hermitbox-snapshots'].encryptedFormat
// `age` v1 format constants (https://age-encryption.org/v1); `age-encryption` does not export them.
export const PQ_STANZA_TAG = 'mlkem768x25519'
/** Bound prefix reads for `age` header parsing; single-recipient ML-KEM headers are ~2 KB. */
export const MAX_AGE_HEADER_BYTES = 64 * 1024

const GREASE_STANZA_SUFFIX = '-grease'
const AGE_V1_BANNER = 'age-encryption.org/v1'
const AGE_PQ_SECRET_PREFIX = 'AGE-SECRET-KEY-PQ-1'
const AGE_PQ_RECIPIENT_PREFIX = 'age1pq1'
const BECH32_DATA_CHARS = /^[qpzry9x8gf2tvdw0s3jn54khce6mua7l]+$/
const FILE_KEY_BYTES = 16
const STREAM_NONCE_BYTES = 16
const STREAM_CHUNK_BYTES = 64 * 1024
const STREAM_TAG_BYTES = 16
const STREAM_ENCRYPTED_CHUNK_BYTES = STREAM_CHUNK_BYTES + STREAM_TAG_BYTES

export interface ActiveArchiveKey {
  readonly keyId: string
  readonly recipient: string
  readonly algorithm: typeof ARCHIVE_ENCRYPTION_ALGORITHM
}

/** Generate a fresh hybrid post-quantum `age` identity (`AGE-SECRET-KEY-PQ-1...`). */
export function generateArchiveKey(): Promise<string> {
  return generateHybridIdentity()
}

/** Validate `HERMITBOX_ARCHIVE_KEYS` entries synchronously, refusing classical `age` keys. */
export function validateArchiveKeyList(raw: string | undefined): string[] {
  if (!raw?.trim()) return []
  const keys = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  const seen = new Set<string>()
  for (const key of keys) {
    if (key.startsWith('AGE-SECRET-KEY-1')) {
      throw new Error(
        'HERMITBOX_ARCHIVE_KEYS requires hybrid post-quantum identities (AGE-SECRET-KEY-PQ-1...), not classical AGE-SECRET-KEY-1 keys',
      )
    }
    if (!key.startsWith(AGE_PQ_SECRET_PREFIX)) {
      throw new Error(
        'HERMITBOX_ARCHIVE_KEYS entries must start with AGE-SECRET-KEY-PQ-1',
      )
    }
    const suffix = key.slice(AGE_PQ_SECRET_PREFIX.length).toLowerCase()
    if (suffix.length < 16 || !BECH32_DATA_CHARS.test(suffix)) {
      throw new Error(
        'HERMITBOX_ARCHIVE_KEYS contains an invalid post-quantum age identity',
      )
    }
    if (seen.has(key)) {
      throw new Error('HERMITBOX_ARCHIVE_KEYS repeats an identity')
    }
    seen.add(key)
  }
  return keys
}

function keyIdForRecipient(recipient: string): string {
  return createHash('sha256')
    .update('hermitbox-archive-key-v1\0')
    .update(recipient)
    .digest('hex')
    .slice(0, 16)
}

/** Parse and validate the ASCII `age` v1 header prefix, enforcing `mlkem768x25519` stanzas only. */
function inspectAgeHeader(prefix: Uint8Array): Uint8Array {
  const banner = Buffer.from(`${AGE_V1_BANNER}\n`, 'ascii')
  if (
    prefix.length < banner.length ||
    !Buffer.from(prefix.subarray(0, banner.length)).equals(banner)
  ) {
    throw new Error('Archive does not start with an age v1 header')
  }
  const buf = Buffer.from(prefix)
  const macPrefixIdx = buf.indexOf('\n--- ', banner.length - 1)
  if (macPrefixIdx < 0) {
    throw new Error('Archive header MAC line was not found within prefix limit')
  }
  const macLineEnd = buf.indexOf('\n', macPrefixIdx + 1)
  if (macLineEnd < 0) {
    throw new Error('Archive header MAC line is incomplete within prefix limit')
  }
  const headerSlice = prefix.subarray(0, macLineEnd + 1)
  const bodyLines = buf
    .subarray(banner.length, macPrefixIdx)
    .toString('utf8')
    .split('\n')
  let pqStanzaCount = 0
  for (const line of bodyLines) {
    if (!line.startsWith('-> ')) continue
    const tag = line.slice(3).split(' ', 1)[0]
    const isGrease =
      tag.length > GREASE_STANZA_SUFFIX.length &&
      tag.endsWith(GREASE_STANZA_SUFFIX)
    if (tag === PQ_STANZA_TAG) {
      pqStanzaCount++
    } else if (!isGrease) {
      throw new Error(
        `Archive header uses disallowed recipient stanza ${tag || '<empty>'}`,
      )
    }
  }
  if (pqStanzaCount === 0) {
    throw new Error('Archive header has no mlkem768x25519 recipient stanza')
  }
  return headerSlice
}

/** Control-held post-quantum `age` identity ring: first seals new writes, every entry unwraps/decrypts. */
export class ArchiveKeyRing {
  readonly active: ActiveArchiveKey
  readonly #identities: readonly string[]

  private constructor(active: ActiveArchiveKey, identities: readonly string[]) {
    this.active = active
    this.#identities = identities
  }

  static async fromIdentities(
    identities: readonly string[],
  ): Promise<ArchiveKeyRing> {
    if (identities.length === 0) {
      throw new Error('At least one post-quantum archive identity is required')
    }
    const validated = validateArchiveKeyList(identities.join(','))
    const recipients: string[] = []
    for (const id of validated) {
      const recipient = await identityToRecipient(id)
      if (!recipient.startsWith(AGE_PQ_RECIPIENT_PREFIX)) {
        throw new Error(
          'Derived archive recipient must be post-quantum age1pq1',
        )
      }
      recipients.push(recipient)
    }
    const activeRecipient = recipients[0]
    if (!activeRecipient) {
      throw new Error('Missing active archive recipient')
    }
    return new ArchiveKeyRing(
      {
        keyId: keyIdForRecipient(activeRecipient),
        recipient: activeRecipient,
        algorithm: ARCHIVE_ENCRYPTION_ALGORITHM,
      },
      validated,
    )
  }

  #newDecrypter(): Decrypter {
    const decrypter = new Decrypter()
    for (const identity of this.#identities) decrypter.addIdentity(identity)
    return decrypter
  }

  async unwrapHeader(prefix: Uint8Array): Promise<{
    fileKeyBase64: string
    headerBytes: number
  }> {
    const headerSlice = inspectAgeHeader(prefix)
    const fileKey = await this.#newDecrypter().decryptHeader(headerSlice)
    if (fileKey.length !== FILE_KEY_BYTES) {
      throw new Error(
        `Unexpected unwrapped age file key length ${fileKey.length}`,
      )
    }
    return {
      fileKeyBase64: Buffer.from(fileKey).toString('base64'),
      headerBytes: headerSlice.length,
    }
  }

  plaintextSize(ciphertextBytes: number, headerBytes: number): number {
    const payload = ciphertextBytes - headerBytes - STREAM_NONCE_BYTES
    if (payload < STREAM_TAG_BYTES) {
      throw new Error(
        'Encrypted archive is smaller than the minimum age payload',
      )
    }
    if (payload === STREAM_TAG_BYTES) return 0
    const fullChunks = Math.floor(payload / STREAM_ENCRYPTED_CHUNK_BYTES)
    const lastChunk = payload % STREAM_ENCRYPTED_CHUNK_BYTES
    if (lastChunk > 0 && lastChunk <= STREAM_TAG_BYTES) {
      throw new Error('Encrypted archive has an invalid final chunk size')
    }
    return (
      payload -
      fullChunks * STREAM_TAG_BYTES -
      (lastChunk > 0 ? STREAM_TAG_BYTES : 0)
    )
  }

  decryptStream(
    ciphertext: ReadableStream<Uint8Array>,
  ): Promise<ReadableStreamWithSize> {
    return this.#newDecrypter().decrypt(ciphertext)
  }
}
