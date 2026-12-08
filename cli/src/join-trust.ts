// SPDX-License-Identifier: AGPL-3.0-only
/** Independent release-key authentication for fleet bootstrap; fleet data never supplies trusted keys. */
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import {
  type BootstrapOffer,
  bootstrapStatement,
} from '../../control/src/join-bootstrap.ts'
import {
  JOIN_TOKEN_HASH_ALG,
  JOIN_TOKEN_PREFIX,
  JOIN_TOKEN_VERSION,
} from '../../control/src/join-token.ts'
import {
  RELEASE_KEY_TYPE,
  RELEASE_SIGNATURE_BYTES,
  verifyReleaseKey,
} from '../../control/src/release-signature.ts'
import {
  compareReleaseVersion,
  isReleaseVersion,
} from '../../control/src/release-version.ts'
import releaseKeys from '../../deploy/release-keys.pem' with { type: 'text' }

export function joinTarget(token: string) {
  if (
    !token.startsWith(JOIN_TOKEN_PREFIX) ||
    token.length > 64 * 1024 ||
    !/^[A-Za-z0-9_-]+$/.test(token.slice(JOIN_TOKEN_PREFIX.length))
  )
    throw new Error('Invalid join token')
  let payload: { v?: unknown; alg?: unknown; u?: unknown; h?: unknown }
  try {
    payload = JSON.parse(
      Buffer.from(
        token.slice(JOIN_TOKEN_PREFIX.length),
        'base64url',
      ).toString(),
    )
  } catch {
    throw new Error('Invalid join token')
  }
  if (payload.v !== undefined && payload.v !== JOIN_TOKEN_VERSION)
    throw new Error(`Unsupported join token version: ${String(payload.v)}`)
  if (payload.alg !== undefined && payload.alg !== JOIN_TOKEN_HASH_ALG)
    throw new Error(
      `Unsupported join token CA hash algorithm: ${String(payload.alg)}`,
    )
  if (
    typeof payload.u !== 'string' ||
    typeof payload.h !== 'string' ||
    !/^[a-f0-9]{64}$/.test(payload.h)
  )
    throw new Error('Join token has no endpoint or CA pin')
  const url = new URL(payload.u)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.href.replace(/\/+$/, '') !== payload.u.replace(/\/+$/, '')
  )
    throw new Error('Join endpoint must be canonical HTTPS')
  return { url: url.href.replace(/\/+$/, ''), hash: payload.h }
}
export function verifyBootstrapOffer(
  value: unknown,
  trustedKeys = releaseKeys,
): BootstrapOffer {
  const offer = value as Partial<BootstrapOffer> | null
  if (
    !offer ||
    typeof offer.version !== 'string' ||
    typeof offer.sha256 !== 'string' ||
    typeof offer.signature !== 'string' ||
    offer.signature.length !== RELEASE_SIGNATURE_BYTES * 2 ||
    !/^[a-f0-9]+$/i.test(offer.signature)
  )
    throw new Error('Bootstrap has no valid release signature')
  if (!isReleaseVersion(offer.version) || !isReleaseVersion(HERMITBOX_VERSION))
    throw new Error('Invalid bootstrap version')
  if (compareReleaseVersion(offer.version, HERMITBOX_VERSION) < 0)
    throw new Error('Bootstrap release is older than this CLI')
  if (
    offer.minInstallerVersion !== undefined &&
    offer.minInstallerVersion !== null
  ) {
    if (!isReleaseVersion(offer.minInstallerVersion))
      throw new Error('Invalid bootstrap minimum installer version')
    if (compareReleaseVersion(HERMITBOX_VERSION, offer.minInstallerVersion) < 0)
      throw new Error(
        `Bootstrap requires installer version ${offer.minInstallerVersion} or newer`,
      )
  }
  if (
    offer.algorithm !== undefined &&
    offer.algorithm !== null &&
    offer.algorithm !== RELEASE_KEY_TYPE
  )
    throw new Error(
      `Unsupported bootstrap signature algorithm ${offer.algorithm}`,
    )
  const statement = Buffer.from(bootstrapStatement(offer.version, offer.sha256))
  const valid = verifyReleaseKey(
    trustedKeys,
    statement,
    Buffer.from(offer.signature, 'hex'),
    {
      ...(offer.keyId != null ? { keyId: offer.keyId } : {}),
      ...(offer.algorithm != null ? { algorithm: offer.algorithm } : {}),
      ...(offer.role != null ? { role: offer.role } : {}),
    },
  )
  if (!valid)
    throw new Error('Bootstrap signature is not from a trusted release key')
  return offer as BootstrapOffer
}
