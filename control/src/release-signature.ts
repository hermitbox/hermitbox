// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The release signature: ML-DSA-65 (FIPS 204), pure, with an empty context, as node:crypto's
 * `sign(null, …)` makes one and hermitboxd's upgrade/trust.rs checks it. The CLI checks host
 * bundles, server manifests and join bootstraps with it, control passes signatures on, and the
 * release tools (control/tools/release-sign.ts) make them. Which statement is signed is each
 * artifact's own module (bundle-release.ts, join-bootstrap.ts, server-release.ts), not this one.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  sign,
  verify,
} from 'node:crypto'
import * as asn1js from 'asn1js'

/** node:crypto's name for an ML-DSA-65 key (`KeyObject.asymmetricKeyType`), the only kind of key
 * a release is signed or checked with. */
export const RELEASE_KEY_TYPE = 'ml-dsa-65'

/** An ML-DSA-65 signature's length in bytes: FIPS 204, section 4, Table 2 ("Sizes (in bytes) of
 * keys and signatures of ML-DSA"). Every `.sig` a release publishes is one, raw. */
export const RELEASE_SIGNATURE_BYTES = 3309

export type ReleaseKeyRole = 'active' | 'recovery'

export interface ReleaseKeyInfo {
  id: string
  role: ReleaseKeyRole
  algorithm: typeof RELEASE_KEY_TYPE
  sha256: string
  key: KeyObject
}

const PUBLIC_KEY_RE =
  /-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g

function parsePreamble(
  preamble: string,
  spkiDer: Buffer,
): { id: string; role: ReleaseKeyRole; sha256: string } {
  const sha256 = createHash('sha256').update(spkiDer).digest('hex')
  let id: string | undefined
  let role: ReleaseKeyRole | undefined
  for (const rawLine of preamble.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('id:')) {
      if (id !== undefined)
        throw new Error('Release key block repeats id header')
      const value = line.slice('id:'.length).trim()
      if (!value) throw new Error('Release key id header cannot be empty')
      id = value
    } else if (line.startsWith('role:')) {
      if (role !== undefined)
        throw new Error('Release key block repeats role header')
      const value = line.slice('role:'.length).trim()
      if (value !== 'active' && value !== 'recovery')
        throw new Error(`Invalid release key role "${value}"`)
      role = value
    }
  }
  return {
    id: id ?? sha256.slice(0, 16),
    role: role ?? 'active',
    sha256,
  }
}

/** Every PUBLIC KEY block in `pem` with optional `id:` and `role:` preamble headers; a key of
 * another algorithm, invalid role or duplicate ID is refused, naming it. */
export function parseReleaseKeys(pem: string): ReleaseKeyInfo[] {
  const seenIds = new Set<string>()
  const entries: ReleaseKeyInfo[] = []
  let cursor = 0
  for (const match of pem.matchAll(PUBLIC_KEY_RE)) {
    const start = match.index ?? 0
    const block = match[0]
    const preamble = pem.slice(cursor, start)
    cursor = start + block.length
    const key = createPublicKey(block)
    if (key.asymmetricKeyType !== RELEASE_KEY_TYPE)
      throw new Error(
        `A release key must be ${RELEASE_KEY_TYPE}, not ${key.asymmetricKeyType}`,
      )
    const spkiDer = key.export({ type: 'spki', format: 'der' })
    const { id, role, sha256 } = parsePreamble(preamble, spkiDer)
    if (seenIds.has(id)) throw new Error(`Duplicate release key id "${id}"`)
    seenIds.add(id)
    entries.push({ id, role, algorithm: RELEASE_KEY_TYPE, sha256, key })
  }
  return entries
}

/** Every PUBLIC KEY block in `pem`, as `deploy/release-keys.pem` holds them with words around
 * them; node:crypto reads one SubjectPublicKeyInfo per `createPublicKey` call. A key of another
 * algorithm is refused, naming it. */
export function releaseKeys(pem: string): KeyObject[] {
  return parseReleaseKeys(pem).map((entry) => entry.key)
}

/** Verifies `signature` over `statement` against `pem`, enforcing optional key ID, algorithm or
 * role expectations without fallback. Returns the matched key entry or null. */
export function verifyReleaseKey(
  pem: string,
  statement: Uint8Array,
  signature: Uint8Array,
  expected?: {
    keyId?: string
    algorithm?: string
    role?: string
  },
): ReleaseKeyInfo | null {
  if (signature.length !== RELEASE_SIGNATURE_BYTES) return null
  if (
    expected?.algorithm !== undefined &&
    expected.algorithm !== RELEASE_KEY_TYPE
  )
    return null
  if (
    expected?.role !== undefined &&
    expected.role !== 'active' &&
    expected.role !== 'recovery'
  )
    return null
  let entries: ReleaseKeyInfo[]
  try {
    entries = parseReleaseKeys(pem)
  } catch {
    return null
  }
  return (
    entries.find(
      (entry) =>
        (expected?.keyId === undefined || entry.id === expected.keyId) &&
        (expected?.role === undefined || entry.role === expected.role) &&
        verify(null, statement, entry.key, signature),
    ) ?? null
  )
}

/** Whether `signature` is one of `pem`'s release keys' over `statement`. A file that holds no
 * ML-DSA-65 key, or a signature of another length, is never a release's. */
export function signedByReleaseKey(
  pem: string,
  statement: Uint8Array,
  signature: Uint8Array,
) {
  return verifyReleaseKey(pem, statement, signature) !== null
}

/**
 * The private key in RFC 9881's ML-DSA-PrivateKey CHOICE (draft-ietf-lamps-dilithium-certificates),
 * the PKCS#8 privateKey of an ML-DSA key:
 *
 * ```asn1
 * ML-DSA-PrivateKey ::= CHOICE {
 *   seed [0] IMPLICIT OCTET STRING (SIZE (32)),
 *   expandedKey OCTET STRING,
 *   both SEQUENCE { seed OCTET STRING (SIZE (32)), expandedKey OCTET STRING } }
 * ```
 *
 * `seed`'s context tag, and its length: FIPS 204's 32-byte seed ξ, from which the key is made.
 */
const ML_DSA_PRIVATE_KEY = { seedTag: 0, seedBytes: 32 } as const

/** asn1js's number for a context-specific tag's class (`idBlock.tagClass`, which runs from 1,
 * universal, to 4, private, in X.690's order). */
const ASN1JS_CONTEXT_SPECIFIC = 3

/**
 * The private key in `pem`, a PKCS#8 PRIVATE KEY. Bun's node:crypto (BoringSSL) reads an ML-DSA key
 * only in the `seed` form, and OpenSSL's `genpkey` writes `both` by default, so a `both` key is
 * read by its seed, and the expanded key beside it, which the seed makes again, is left aside. A
 * key that holds no seed (`expandedKey` alone) is refused, saying so.
 */
export function releasePrivateKey(pem: string | Buffer): KeyObject {
  try {
    return createPrivateKey(pem)
  } catch (refused) {
    const seedOnly = seedForm(pem)
    if (!seedOnly) throw refused
    return createPrivateKey({ key: seedOnly, format: 'der', type: 'pkcs8' })
  }
}

/** `pem`'s PKCS#8 rewritten with only the seed of its `both` ML-DSA-PrivateKey; undefined when it
 * isn't PKCS#8 of that form. */
function seedForm(pem: string | Buffer): Buffer | undefined {
  const body =
    /-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/.exec(
      pem.toString(),
    )?.[1]
  if (body === undefined) return undefined
  const info = asn1js.fromBER(Buffer.from(body, 'base64')).result
  if (!(info instanceof asn1js.Sequence)) return undefined
  const [version, algorithm, privateKey] = info.valueBlock.value
  if (
    !(version instanceof asn1js.Integer && algorithm instanceof asn1js.Sequence)
  )
    return undefined
  if (!(privateKey instanceof asn1js.OctetString)) return undefined
  const choice = asn1js.fromBER(privateKey.valueBlock.valueHexView).result
  if (choice instanceof asn1js.OctetString)
    throw new Error(
      "The private key holds only ML-DSA's expanded key and no seed, which Bun cannot sign with",
    )
  if (!(choice instanceof asn1js.Sequence)) return undefined
  const [seed] = choice.valueBlock.value
  if (
    !(seed instanceof asn1js.OctetString) ||
    seed.valueBlock.valueHexView.length !== ML_DSA_PRIVATE_KEY.seedBytes
  )
    return undefined
  const seedChoice = new asn1js.Primitive({
    idBlock: {
      tagClass: ASN1JS_CONTEXT_SPECIFIC,
      tagNumber: ML_DSA_PRIVATE_KEY.seedTag,
    },
    valueHex: seed.valueBlock.valueHexView,
  })
  const rewritten = new asn1js.Sequence({
    value: [
      new asn1js.Integer({ value: 0 }),
      algorithm,
      new asn1js.OctetString({ valueHex: seedChoice.toBER() }),
    ],
  })
  return Buffer.from(rewritten.toBER())
}

/** `key`'s release signature over `statement`; refuses any key but an ML-DSA-65 private one. */
export function signRelease(key: KeyObject, statement: Uint8Array): Buffer {
  if (key.type !== 'private' || key.asymmetricKeyType !== RELEASE_KEY_TYPE)
    throw new Error(
      `Releases are signed with an ${RELEASE_KEY_TYPE} private key`,
    )
  return sign(null, statement, key)
}
