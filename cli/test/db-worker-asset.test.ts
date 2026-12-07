// SPDX-License-Identifier: AGPL-3.0-only
/** The hermitbox-db Worker taken from a release: returned only when this machine's manifest is
 * signed by a trusted release key and lists the bundle's sha256; refused, saying why, otherwise.
 * Uses inert files and a test-only signing key. */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { releaseAsset } from '../../control/src/bundle-release.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import {
  DB_WORKER_ASSET,
  RELEASE_FILES,
  serverManifest,
  serverManifestName,
} from '../../control/src/server-release.ts'
import { releaseClientFile } from '../src/up-assets.ts'

const keys = generateKeyPairSync('ml-dsa-65')
const trusted = keys.publicKey
  .export({ type: 'spki', format: 'pem' })
  .toString()
const other = generateKeyPairSync('ml-dsa-65')
const worker = Buffer.from('\0inert hermitbox-db bundle')
let source: string

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/** Writes every server file, the bundle, and this machine's manifest signed by `by`. */
function release(options: { listBundle?: boolean; by?: typeof keys } = {}) {
  const hashes = new Map<string, string>()
  for (const file of RELEASE_FILES) {
    const bytes = Buffer.from(`\0inert ${file}`)
    writeFileSync(join(source, releaseAsset(file)), bytes)
    hashes.set(releaseAsset(file), sha(bytes))
  }
  writeFileSync(join(source, releaseAsset(DB_WORKER_ASSET)), worker)
  if (options.listBundle ?? true)
    hashes.set(releaseAsset(DB_WORKER_ASSET), sha(worker))
  const body = Buffer.from(
    serverManifest(HERMITBOX_VERSION, process.arch, hashes),
  )
  const name = serverManifestName(process.arch)
  writeFileSync(join(source, name), body)
  writeFileSync(
    join(source, `${name}.sig`),
    sign(null, body, (options.by ?? keys).privateKey),
  )
}

const refusal = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error('It was not refused')
    },
    (error: Error) => error.message,
  )

beforeEach(() => {
  source = mkdtempSync(join(tmpdir(), 'hermitbox-db-asset-test-'))
})
afterEach(() => rmSync(source, { recursive: true, force: true }))

test('a bundle the signed manifest lists comes back byte for byte', async () => {
  release()
  const bytes = await releaseClientFile(DB_WORKER_ASSET, source, trusted)
  expect(Buffer.from(bytes)).toEqual(worker)
})

test('a bundle whose bytes differ from the signed digest is refused', async () => {
  release()
  writeFileSync(join(source, releaseAsset(DB_WORKER_ASSET)), 'tampered')
  expect(
    await refusal(releaseClientFile(DB_WORKER_ASSET, source, trusted)),
  ).toContain('failed SHA256 verification')
})

test('a manifest another key signed is refused before the bundle is read', async () => {
  release({ by: other })
  expect(
    await refusal(releaseClientFile(DB_WORKER_ASSET, source, trusted)),
  ).toBe('Server asset manifest signature is not from a trusted release key')
  // The bundle on disk is untouched: nothing was taken from an unauthenticated release.
  expect(readFileSync(join(source, releaseAsset(DB_WORKER_ASSET)))).toEqual(
    worker,
  )
})

test('a release whose manifest lists no bundle says so', async () => {
  release({ listBundle: false })
  expect(
    await refusal(releaseClientFile(DB_WORKER_ASSET, source, trusted)),
  ).toContain('lists no')
})
