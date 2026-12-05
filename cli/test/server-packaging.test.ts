// SPDX-License-Identifier: AGPL-3.0-only
/** Exercise the release signing tool against the files published for each machine. */
import { expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { releaseAsset } from '../../control/src/bundle-release.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import {
  AGENTOS_ASSET,
  parseServerManifest,
  RELEASE_FILES,
  RELEASE_IMAGE_ENTRY,
  serverManifestName,
} from '../../control/src/server-release.ts'

test('server packaging signs the files shipped for each release architecture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-server-packaging-'))
  try {
    const { publicKey, privateKey } = generateKeyPairSync('ml-dsa-65')
    const key = join(dir, 'fixture.key')
    writeFileSync(key, privateKey.export({ format: 'pem', type: 'pkcs8' }), {
      mode: 0o600,
    })
    const sign = (arch: string, ...image: string[]) =>
      Bun.spawnSync([
        process.execPath,
        'control/tools/server-sign.ts',
        dir,
        key,
        arch,
        ...image,
      ])
    const index = 'e'.repeat(64)
    for (const arch of ['x64', 'arm64']) {
      const names =
        arch === 'x64'
          ? [...RELEASE_FILES, 'vm-bundle.json', AGENTOS_ASSET]
          : RELEASE_FILES
      const expected = new Map<string, string>()
      for (const name of names) {
        const asset = releaseAsset(name, arch)
        writeFileSync(join(dir, asset), asset)
        expected.set(asset, createHash('sha256').update(asset).digest('hex'))
      }
      // The release image's index digest is signed into each machine's manifest.
      expect(sign(arch, `sha256:${index}`).exitCode).toBe(0)
      expected.set(RELEASE_IMAGE_ENTRY, index)
      const path = join(dir, serverManifestName(arch))
      const manifest = readFileSync(path)
      expect(
        verify(null, manifest, publicKey, readFileSync(`${path}.sig`)),
      ).toBe(true)
      expect(parseServerManifest(manifest, HERMITBOX_VERSION, arch)).toEqual(
        expected,
      )
    }
    expect(sign('x64', 'latest').exitCode).not.toBe(0)
    // A release is signed only with an ML-DSA-65 key.
    const ed25519 = generateKeyPairSync('ed25519').privateKey.export({
      format: 'pem',
      type: 'pkcs8',
    })
    writeFileSync(key, ed25519, { mode: 0o600 })
    const refused = sign('x64')
    expect(refused.exitCode).not.toBe(0)
    expect(refused.stderr.toString()).toContain('ml-dsa-65 private key')
    rmSync(join(dir, releaseAsset('hermitboxd.sig', 'arm64')))
    expect(sign('arm64').exitCode).not.toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
