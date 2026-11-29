// SPDX-License-Identifier: AGPL-3.0-only
/** Independent release-key authentication for fleet bootstrap; fleet data never supplies trusted keys. */
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import {
  type BootstrapOffer,
  bootstrapStatement,
} from '../../control/src/join-bootstrap.ts'
import { JOIN_TOKEN_PREFIX } from '../../control/src/join-token.ts'
import {
  RELEASE_SIGNATURE_BYTES,
  signedByReleaseKey,
} from '../../control/src/release-signature.ts'
import releaseKeys from '../../deploy/release-keys.pem' with { type: 'text' }

export function joinTarget(token: string) {
  if (
    !token.startsWith(JOIN_TOKEN_PREFIX) ||
    token.length > 64 * 1024 ||
    !/^[A-Za-z0-9_-]+$/.test(token.slice(JOIN_TOKEN_PREFIX.length))
  )
    throw new Error('Invalid join token')
  let payload: { u?: unknown; h?: unknown }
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
const versionParts = (value: string) => {
  if (value.length > 64 || !/^\d+\.\d+\.\d+$/.test(value))
    throw new Error('Invalid bootstrap version')
  return value.split('.').map(BigInt)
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
  const offered = versionParts(offer.version),
    minimum = versionParts(HERMITBOX_VERSION)
  for (let i = 0; i < minimum.length; i++) {
    if ((offered[i] ?? 0n) < (minimum[i] ?? 0n))
      throw new Error('Bootstrap release is older than this CLI')
    if ((offered[i] ?? 0n) > (minimum[i] ?? 0n)) break
  }
  const statement = Buffer.from(bootstrapStatement(offer.version, offer.sha256))
  const valid = signedByReleaseKey(
    trustedKeys,
    statement,
    Buffer.from(offer.signature, 'hex'),
  )
  if (!valid)
    throw new Error('Bootstrap signature is not from a trusted release key')
  return offer as BootstrapOffer
}
