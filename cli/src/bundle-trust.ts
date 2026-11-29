// SPDX-License-Identifier: AGPL-3.0-only
/** Authenticate the complete archive before extraction. Trust comes from the compiled release
 * keys, never an environment variable, download server, archive or fleet endpoint. */
import { bundleStatement } from '../../control/src/bundle-release.ts'
import {
  RELEASE_KEY_TYPE,
  RELEASE_SIGNATURE_BYTES,
  signedByReleaseKey,
} from '../../control/src/release-signature.ts'
import productionKeys from '../../deploy/release-keys.pem' with { type: 'text' }

// An isolated CI compilation can substitute a fixture public key. Normal release builds do
// not define this symbol; no runtime option or environment can enable fixture trust.
declare const HERMITBOX_PREVIEW_PUBLIC_KEY: string | undefined
const compiledKeys =
  typeof HERMITBOX_PREVIEW_PUBLIC_KEY === 'undefined'
    ? productionKeys
    : HERMITBOX_PREVIEW_PUBLIC_KEY

export function verifyBundleSignature(
  version: string,
  digest: string,
  signature: Uint8Array,
  keys = compiledKeys,
) {
  verifyReleaseSignature(
    'Host bundle',
    Buffer.from(bundleStatement(version, digest)),
    signature,
    keys,
  )
}

export function verifyReleaseSignature(
  artifact: 'Host bundle' | 'Server asset manifest',
  statement: Uint8Array,
  signature: Uint8Array,
  keys = compiledKeys,
) {
  if (signature.length !== RELEASE_SIGNATURE_BYTES)
    throw new Error(`${artifact} signature must be ${RELEASE_KEY_TYPE}`)
  if (!signedByReleaseKey(keys, statement, signature))
    throw new Error(`${artifact} signature is not from a trusted release key`)
}
