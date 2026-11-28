// SPDX-License-Identifier: AGPL-3.0-only
/** Authenticate the complete archive before extraction. Trust comes from the compiled release
 * keys, never an environment variable, download server, archive or fleet endpoint. */
import { createPublicKey, verify } from 'node:crypto'
import { bundleStatement } from '../../control/src/bundle-release.ts'
import productionKeys from '../../deploy/release-keys.pem' with { type: 'text' }

// An isolated CI compilation can substitute a fixture public key. Normal release builds do
// not define this symbol; no runtime option or environment can enable fixture trust.
declare const HERMITBOX_PREVIEW_PUBLIC_KEY: string | undefined
const compiledKeys =
  typeof HERMITBOX_PREVIEW_PUBLIC_KEY === 'undefined' ? productionKeys : HERMITBOX_PREVIEW_PUBLIC_KEY

export function verifyBundleSignature(
  version: string,
  digest: string,
  signature: Uint8Array,
  keys = compiledKeys,
) {
  verifyReleaseSignature('Host bundle', Buffer.from(bundleStatement(version, digest)), signature, keys)
}

export function verifyReleaseSignature(
  artifact: 'Host bundle' | 'Server asset manifest',
  statement: Uint8Array,
  signature: Uint8Array,
  keys = compiledKeys,
) {
  if (signature.length !== 64) throw new Error(`${artifact} signature must be Ed25519`)
  const valid = (keys.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? []).some(
    (pem) => {
      const key = createPublicKey(pem)
      return key.asymmetricKeyType === 'ed25519' && verify(null, statement, key, signature)
    },
  )
  if (!valid) throw new Error(`${artifact} signature is not from a trusted release key`)
}
