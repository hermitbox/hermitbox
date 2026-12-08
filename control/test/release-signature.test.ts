// SPDX-License-Identifier: AGPL-3.0-only
/** Release keys and signatures (src/release-signature.ts) and the release workflows' signing tools,
 * with keys in each PKCS#8 form an ML-DSA private key comes in. Not the statements each artifact
 * signs, which their own tests hold. */
import { describe, expect, test } from 'bun:test'
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  verify,
} from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as asn1js from 'asn1js'
import { hashFile } from '../../cli/src/bundle-download.ts'
import { bundleStatement, HOST_BUNDLE } from '../src/bundle-release.ts'
import { HERMITBOX_VERSION } from '../src/generated/release.ts'
import {
  parseReleaseKeys,
  RELEASE_KEY_TYPE,
  RELEASE_SIGNATURE_BYTES,
  releaseKeys,
  releasePrivateKey,
  signedByReleaseKey,
  signRelease,
  verifyReleaseKey,
} from '../src/release-signature.ts'

/** An ML-DSA-65 expanded private key's length: FIPS 204, section 4, Table 2. Its bytes here are
 * no key's, so a signature that verifies was made from the seed alone. */
const EXPANDED_BYTES = 4032

/** `key`'s PKCS#8 as RFC 9881 writes the other two choices of its ML-DSA-PrivateKey: `both`, as
 * OpenSSL's genpkey does by default, or `expandedKey` alone. */
function pkcs8(key: KeyObject, form: 'both' | 'expandedKey') {
  const info = asn1js.fromBER(key.export({ type: 'pkcs8', format: 'der' }))
    .result as asn1js.Sequence
  const [, algorithm, privateKey] = info.valueBlock.value as [
    asn1js.Integer,
    asn1js.Sequence,
    asn1js.OctetString,
  ]
  const seed = asn1js.fromBER(privateKey.valueBlock.valueHexView)
    .result as asn1js.Primitive
  const expanded = new asn1js.OctetString({
    valueHex: Buffer.alloc(EXPANDED_BYTES, 0x5a),
  })
  const choice =
    form === 'both'
      ? new asn1js.Sequence({
          value: [
            new asn1js.OctetString({ valueHex: seed.valueBlock.valueHexView }),
            expanded,
          ],
        })
      : expanded
  const der = new asn1js.Sequence({
    value: [
      new asn1js.Integer({ value: 0 }),
      algorithm,
      new asn1js.OctetString({ valueHex: choice.toBER() }),
    ],
  }).toBER()
  const lines =
    Buffer.from(der)
      .toString('base64')
      .match(/.{1,64}/g) ?? []
  return `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`
}

const tool = (name: string, args: string[], env: Record<string, string> = {}) =>
  Bun.spawnSync([process.execPath, `control/tools/${name}`, ...args], {
    env: { ...process.env, ...env },
  })

describe('release signatures', () => {
  const { privateKey, publicKey } = generateKeyPairSync(RELEASE_KEY_TYPE)
  const trusted = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const statement = Buffer.from(
    `hermitboxd release\n9.9.9\n${'ab'.repeat(32)}\n`,
  )

  test('are ML-DSA-65 of their length, by a release key, and nothing else is', () => {
    const signature = signRelease(privateKey, statement)
    expect(signature.length).toBe(RELEASE_SIGNATURE_BYTES)
    expect(signedByReleaseKey(trusted, statement, signature)).toBe(true)
    expect(
      signedByReleaseKey(trusted, Buffer.from('another statement'), signature),
    ).toBe(false)
    const ed25519 = generateKeyPairSync('ed25519')
    expect(() => signRelease(ed25519.privateKey, statement)).toThrow(
      `${RELEASE_KEY_TYPE} private key`,
    )
    const other = ed25519.publicKey
      .export({ type: 'spki', format: 'pem' })
      .toString()
    expect(() => releaseKeys(`${trusted}${other}`)).toThrow('not ed25519')
    expect(signedByReleaseKey(`${trusted}${other}`, statement, signature)).toBe(
      false,
    )
  })

  test('parse key IDs and active/recovery roles, and enforce expected signer metadata', () => {
    const committed = parseReleaseKeys(
      readFileSync('deploy/release-keys.pem', 'utf8'),
    )
    expect(committed.map((k) => ({ id: k.id, role: k.role }))).toEqual([
      { id: 'release-2026-ml-dsa-65', role: 'active' },
      { id: 'recovery-2026-ml-dsa-65', role: 'recovery' },
    ])

    const active = generateKeyPairSync(RELEASE_KEY_TYPE)
    const recovery = generateKeyPairSync(RELEASE_KEY_TYPE)
    const bundle = [
      'id: release-next',
      'role: active',
      active.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      'id: recovery-next',
      'role: recovery',
      recovery.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    ].join('\n')
    const parsed = parseReleaseKeys(bundle)
    expect(parsed.map((k) => [k.id, k.role])).toEqual([
      ['release-next', 'active'],
      ['recovery-next', 'recovery'],
    ])

    const recoverySig = signRelease(recovery.privateKey, statement)
    expect(
      verifyReleaseKey(bundle, statement, recoverySig, {
        keyId: 'recovery-next',
        algorithm: RELEASE_KEY_TYPE,
        role: 'recovery',
      })?.id,
    ).toBe('recovery-next')
    expect(
      verifyReleaseKey(bundle, statement, recoverySig, { role: 'active' }),
    ).toBeNull()
    expect(
      verifyReleaseKey(bundle, statement, recoverySig, {
        keyId: 'release-next',
      }),
    ).toBeNull()
    expect(
      verifyReleaseKey(bundle, statement, recoverySig, {
        algorithm: 'ed25519',
      }),
    ).toBeNull()

    expect(() =>
      parseReleaseKeys(
        `id: same\nrole: active\n${trusted}id: same\nrole: recovery\n${recovery.publicKey.export({ type: 'spki', format: 'pem' }).toString()}`,
      ),
    ).toThrow('Duplicate release key id')
    expect(() =>
      parseReleaseKeys(`id: bad\nrole: standby\n${trusted}`),
    ).toThrow('Invalid release key role')
  })

  test('are made from the seed of a key OpenSSL wrote in its both form', () => {
    const both = pkcs8(privateKey, 'both')
    // What the workaround is for: Bun reads an ML-DSA key's seed form alone.
    expect(() => createPrivateKey(both)).toThrow()
    const key = releasePrivateKey(both)
    expect(
      createPublicKey(key).export({ type: 'spki', format: 'der' }),
    ).toEqual(publicKey.export({ type: 'spki', format: 'der' }))
    expect(
      verify(null, statement, publicKey, signRelease(key, statement)),
    ).toBe(true)
    // A seed-form key, as Bun and the preview workflows write one, is read as it is.
    const seedForm = privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString()
    expect(
      verify(
        null,
        statement,
        publicKey,
        signRelease(releasePrivateKey(seedForm), statement),
      ),
    ).toBe(true)
    expect(() => releasePrivateKey(pkcs8(privateKey, 'expandedKey'))).toThrow(
      'no seed',
    )
  })

  test('the signing tools take a both-form key and refuse one that is no release key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hermitbox-release-sign-'))
    try {
      const both = pkcs8(privateKey, 'both')
      const keyFile = join(dir, 'release.key')
      writeFileSync(keyFile, both, { mode: 0o600 })
      writeFileSync(join(dir, HOST_BUNDLE), 'archive bytes')
      const bundled = tool('bundle-sign.ts', [dir, keyFile])
      expect(bundled.exitCode, bundled.stderr.toString()).toBe(0)
      const signed = Buffer.from(
        bundleStatement(
          HERMITBOX_VERSION,
          await hashFile(join(dir, HOST_BUNDLE)),
        ),
      )
      expect(
        verify(
          null,
          signed,
          publicKey,
          readFileSync(join(dir, `${HOST_BUNDLE}.sig`)),
        ),
      ).toBe(true)

      const statementFile = join(dir, 'statement')
      writeFileSync(statementFile, statement)
      // This test's key is in no release's deploy/release-keys.pem, so the release tool refuses it,
      // having read its public half from the both form.
      const refused = tool(
        'release-sign.ts',
        ['sign', statementFile, join(dir, 'out.sig')],
        {
          RELEASE_KEY: both,
        },
      )
      expect(refused.exitCode).not.toBe(0)
      expect(refused.stderr.toString()).toContain(
        "public half isn't in deploy/release-keys.pem",
      )
      const unset = tool(
        'release-sign.ts',
        ['sign', statementFile, join(dir, 'out.sig')],
        {
          RELEASE_KEY: '',
        },
      )
      expect(unset.stderr.toString()).toContain(
        'RELEASE_KEY holds no private key',
      )

      const recoveryKeys = generateKeyPairSync(RELEASE_KEY_TYPE)
      const customKeysPath = join(dir, 'release-keys.pem')
      writeFileSync(
        customKeysPath,
        `id: test-recovery\nrole: recovery\n${recoveryKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString()}`,
      )
      const recoveryKeyPem = recoveryKeys.privateKey
        .export({ type: 'pkcs8', format: 'pem' })
        .toString()
      const blockedRecovery = tool(
        'release-sign.ts',
        ['sign', statementFile, join(dir, 'rec.sig')],
        {
          RELEASE_KEY: recoveryKeyPem,
          HERMITBOX_RELEASE_KEYS_FILE: customKeysPath,
        },
      )
      expect(blockedRecovery.exitCode).not.toBe(0)
      expect(blockedRecovery.stderr.toString()).toContain(
        'refuses routine signing',
      )
      const allowedRecovery = tool(
        'release-sign.ts',
        ['sign', '--recovery', statementFile, join(dir, 'rec.sig')],
        {
          RELEASE_KEY: recoveryKeyPem,
          HERMITBOX_RELEASE_KEYS_FILE: customKeysPath,
        },
      )
      expect(allowedRecovery.exitCode, allowedRecovery.stderr.toString()).toBe(
        0,
      )

      const placeholder = join(dir, 'placeholder.sig')
      expect(
        tool('release-sign.ts', ['placeholder', placeholder]).exitCode,
      ).toBe(0)
      expect(readFileSync(placeholder)).toEqual(
        Buffer.alloc(RELEASE_SIGNATURE_BYTES),
      )
      expect(
        tool('release-sign.ts', ['verify', statementFile, placeholder])
          .exitCode,
      ).not.toBe(0)

      const made = tool('release-sign.ts', [
        'keygen',
        join(dir, 'preview.key'),
        join(dir, 'preview.pub'),
      ])
      expect(made.exitCode).toBe(0)
      const preview = createPrivateKey(readFileSync(join(dir, 'preview.key')))
      expect(preview.asymmetricKeyType).toBe(RELEASE_KEY_TYPE)
      expect(
        releaseKeys(readFileSync(join(dir, 'preview.pub'), 'utf8')),
      ).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
