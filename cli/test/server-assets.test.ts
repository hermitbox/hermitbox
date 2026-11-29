// SPDX-License-Identifier: AGPL-3.0-only
/** Verify the server release staging boundary using inert files and a test-only signing key. */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { releaseAsset } from '../../control/src/bundle-release.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import {
  OPTIONAL_RELEASE_FILES,
  RELEASE_FILES,
  releaseFiles,
} from '../src/up-assets.ts'

const keys = generateKeyPairSync('ml-dsa-65')
const trusted = keys.publicKey
  .export({ type: 'spki', format: 'pem' })
  .toString()
const verifyFiles: (source?: string, trustedKeys?: string) => Promise<string> =
  releaseFiles
const manifest = `hermitbox-server-assets-linux-${process.arch}.sha256`
const assets = [...RELEASE_FILES, ...OPTIONAL_RELEASE_FILES]
const bytes = (name: string) => Buffer.from(`\0inert server fixture: ${name}`)
let source: string
let staged: string | undefined

function rows(names: readonly string[], arch: string = process.arch) {
  return names
    .map(
      (name) =>
        `${createHash('sha256')
          .update(readFileSync(join(source, name)))
          .digest('hex')}  ${releaseAsset(name, arch)}\n`,
    )
    .join('')
}

function signedManifest(
  names: readonly string[] = assets,
  version: string = HERMITBOX_VERSION,
  arch: string = process.arch,
) {
  const body = Buffer.from(
    `hermitbox server assets\n${version}\n${arch}\n${rows(names, arch)}`,
  )
  writeFileSync(join(source, manifest), body)
  writeFileSync(
    join(source, `${manifest}.sig`),
    sign(null, body, keys.privateKey),
  )
}

beforeEach(() => {
  source = mkdtempSync(join(tmpdir(), 'hermitbox-server-release-test-'))
  staged = undefined
  for (const name of assets) writeFileSync(join(source, name), bytes(name))
  writeFileSync(join(source, 'SHA256SUMS'), rows(assets))
  signedManifest()
})

afterEach(() => {
  if (staged && staged !== source)
    rmSync(staged, { recursive: true, force: true })
  rmSync(source, { recursive: true, force: true })
})

async function stage(local: boolean = true) {
  staged = await verifyFiles(local ? source : undefined, trusted)
  return staged
}

test('server release accepts the signed bytes of every required and optional asset', async () => {
  const directory = await stage()
  for (const name of assets)
    expect(readFileSync(join(directory, name))).toEqual(bytes(name))
})

for (const name of [
  'hermitbox-control',
  'hermitbox-control-assets.tar.gz',
  'vm-bundle.json',
]) {
  test(`server release rejects changed ${name} despite an agreeing unsigned checksum`, async () => {
    writeFileSync(join(source, name), Buffer.from([0, 42]))
    writeFileSync(join(source, 'SHA256SUMS'), rows(assets))
    await expect(stage()).rejects.toThrow()
  })
}

test('server release stages a private copy of only the signed files', async () => {
  signedManifest(RELEASE_FILES)
  const directory = await stage()
  expect(existsSync(join(directory, 'vm-bundle.json'))).toBe(false)
  writeFileSync(join(source, 'hermitbox-control'), Buffer.from([0, 14]))
  expect(readFileSync(join(directory, 'hermitbox-control'))).toEqual(
    bytes('hermitbox-control'),
  )
})

test('server release refuses a missing manifest signature', async () => {
  rmSync(join(source, `${manifest}.sig`))
  await expect(stage()).rejects.toThrow()
})

test('server release refuses a signed manifest from another version', async () => {
  const nextMajor = Number(HERMITBOX_VERSION.split('.')[0]) + 1
  signedManifest(assets, `${nextMajor}.0.0`)
  await expect(stage()).rejects.toThrow()
})

test('server release refuses a signed manifest from another architecture', async () => {
  signedManifest(
    assets,
    HERMITBOX_VERSION,
    process.arch === 'arm64' ? 'x64' : 'arm64',
  )
  await expect(stage()).rejects.toThrow()
})

test('server download refuses an unsigned change to the manifest before fetching service files', async () => {
  writeFileSync(join(source, 'hermitbox-edge'), Buffer.from([0, 17]))
  writeFileSync(join(source, 'SHA256SUMS'), rows(assets))
  writeFileSync(
    join(source, manifest),
    `hermitbox server assets\n${HERMITBOX_VERSION}\n${process.arch}\n${rows(assets)}`,
  )
  const names = new Map(assets.map((name) => [releaseAsset(name), name]))
  const serviceRequests: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const name = new URL(request.url).pathname.slice(1)
      const service = names.get(name)
      if (service) {
        serviceRequests.push(service)
        return new Response(Bun.file(join(source, service)))
      }
      if ([manifest, `${manifest}.sig`, 'SHA256SUMS'].includes(name))
        return new Response(Bun.file(join(source, name)))
      return new Response(null, { status: 404 })
    },
  })
  const previous = process.env.HERMITBOX_RELEASE_BASE_URL
  process.env.HERMITBOX_RELEASE_BASE_URL = server.url.origin
  try {
    await expect(stage(false)).rejects.toThrow()
    expect(serviceRequests).toEqual([])
  } finally {
    if (previous === undefined) delete process.env.HERMITBOX_RELEASE_BASE_URL
    else process.env.HERMITBOX_RELEASE_BASE_URL = previous
    server.stop(true)
  }
})
