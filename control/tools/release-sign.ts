// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The release workflows' ML-DSA-65 signing (control/src/release-signature.ts), with Bun's
 * node:crypto, since the runners' OpenSSL has no ML-DSA:
 *
 * - `sign <statement> <signature>`: signs with the PEM private key in `RELEASE_KEY`, never one on
 *   the command line, once its public half is one of `deploy/release-keys.pem`'s, and checks the
 *   signature against that file before it is written.
 * - `verify <statement> <signature>`: whether a release key in `deploy/release-keys.pem` signed it.
 * - `keygen <private> <public>`: a preview identity of a test's own, as PEM files.
 * - `placeholder <signature>…`: a file of a signature's length that no key made, for a test's
 *   unsigned build.
 *
 * Which statement a file signs is each artifact's own tool's (join-bootstrap.ts, bundle-sign.ts,
 * server-sign.ts); this one only signs and checks bytes.
 */
import { createPublicKey, generateKeyPairSync } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import releaseKeysPem from '../../deploy/release-keys.pem' with { type: 'text' }
import {
  parseReleaseKeys,
  RELEASE_KEY_TYPE,
  RELEASE_SIGNATURE_BYTES,
  releasePrivateKey,
  signRelease,
  verifyReleaseKey,
} from '../src/release-signature.ts'

const usage = [
  'release-sign.ts sign [--recovery] <statement> <signature-out>   (the key in RELEASE_KEY)',
  'release-sign.ts verify <statement> <signature>',
  'release-sign.ts keygen <private-out> <public-out>',
  'release-sign.ts placeholder <signature-out>...',
].join('\n')

const [command, ...files] = process.argv.slice(2)
const spki = (key: ReturnType<typeof createPublicKey>) =>
  key.export({ type: 'spki', format: 'der' })
const keysPem = process.env.HERMITBOX_RELEASE_KEYS_FILE
  ? readFileSync(process.env.HERMITBOX_RELEASE_KEYS_FILE, 'utf8')
  : releaseKeysPem

if (command === 'sign') {
  const recovery = files.includes('--recovery')
  const positional = files.filter((arg) => arg !== '--recovery')
  if (positional.length !== 2) throw new Error(usage)
  const [statementFile, signatureFile] = positional as [string, string]
  const pem = process.env.RELEASE_KEY
  if (!pem) throw new Error('RELEASE_KEY holds no private key')
  const key = releasePrivateKey(pem)
  const published = spki(createPublicKey(key))
  const matched = parseReleaseKeys(keysPem).find((trusted) =>
    spki(trusted.key).equals(published),
  )
  if (!matched)
    throw new Error(
      "RELEASE_KEY's public half isn't in deploy/release-keys.pem",
    )
  if (matched.role === 'recovery' && !recovery)
    throw new Error(
      `Release key "${matched.id}" has role recovery and refuses routine signing without --recovery`,
    )
  const statement = readFileSync(statementFile)
  const signature = signRelease(key, statement)
  if (
    !verifyReleaseKey(keysPem, statement, signature, {
      keyId: matched.id,
      algorithm: RELEASE_KEY_TYPE,
      role: matched.role,
    })
  )
    throw new Error(
      `The ${RELEASE_KEY_TYPE} signature of ${statementFile} doesn't verify`,
    )
  writeFileSync(signatureFile, signature)
} else if (command === 'verify' && files.length === 2) {
  const [statementFile, signatureFile] = files as [string, string]
  if (
    !verifyReleaseKey(
      keysPem,
      readFileSync(statementFile),
      readFileSync(signatureFile),
    )
  )
    throw new Error(
      `${signatureFile} isn't a release key's ${RELEASE_KEY_TYPE} signature of ${statementFile}`,
    )
} else if (command === 'keygen' && files.length === 2) {
  const [privateFile, publicFile] = files as [string, string]
  const { privateKey, publicKey } = generateKeyPairSync(RELEASE_KEY_TYPE)
  writeFileSync(
    privateFile,
    privateKey.export({ type: 'pkcs8', format: 'pem' }),
    { mode: 0o600 },
  )
  writeFileSync(publicFile, publicKey.export({ type: 'spki', format: 'pem' }))
} else if (command === 'placeholder' && files.length > 0) {
  for (const file of files)
    writeFileSync(file, Buffer.alloc(RELEASE_SIGNATURE_BYTES))
} else {
  throw new Error(usage)
}
