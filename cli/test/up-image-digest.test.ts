// SPDX-License-Identifier: AGPL-3.0-only
/** The image installer starts the release's own image only by the digest its signed manifest
 * names, and an image the operator names as given. */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { releaseAsset } from '../../control/src/bundle-release.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import {
  RELEASE_FILES,
  RELEASE_IMAGE_ENTRY,
  serverManifest,
  serverManifestName,
} from '../../control/src/server-release.ts'
import {
  imageUnit,
  localImage,
  requireReleaseDigest,
  selectImage,
  upImage,
} from '../src/up-image.ts'

const keys = generateKeyPairSync('ml-dsa-65')
const trusted = keys.publicKey
  .export({ type: 'spki', format: 'pem' })
  .toString()
const signed = 'a'.repeat(64)
const pinned = `ghcr.io/hermitbox/hermitbox:${HERMITBOX_VERSION}@sha256:${signed}`
const operatorImage = process.env.HERMITBOX_IMAGE
let source: string

/** Writes the release's signed manifest, with the image index row when `image` is given; `served`
 * replaces that row's digest after signing, as a changed download would. */
function publish(image?: string, served?: string) {
  const hashes = new Map(
    RELEASE_FILES.map((file) => [releaseAsset(file), 'b'.repeat(64)]),
  )
  if (image) hashes.set(RELEASE_IMAGE_ENTRY, image)
  const body = serverManifest(HERMITBOX_VERSION, process.arch, hashes)
  const name = serverManifestName(process.arch)
  writeFileSync(
    join(source, name),
    image && served ? body.replace(image, served) : body,
  )
  writeFileSync(
    join(source, `${name}.sig`),
    sign(null, Buffer.from(body), keys.privateKey),
  )
}

beforeEach(() => {
  source = mkdtempSync(join(tmpdir(), 'hermitbox-image-digest-'))
  delete process.env.HERMITBOX_IMAGE
})

afterEach(() => {
  rmSync(source, { recursive: true, force: true })
  if (operatorImage === undefined) delete process.env.HERMITBOX_IMAGE
  else process.env.HERMITBOX_IMAGE = operatorImage
})

test('the default image is the signed release digest, and its unit starts those bytes', async () => {
  publish(signed)
  const choice = await selectImage(['--image'], source, trusted)
  expect(choice).toEqual({ reference: pinned, origin: 'release' })
  expect(imageUnit(choice.reference)).toContain(
    `/var/run/docker.sock ${pinned}\n`,
  )
})

test('the default image is refused without a digest the release signed', async () => {
  publish()
  await expect(selectImage(['--image'], source, trusted)).rejects.toThrow(
    'names no image',
  )
  publish(signed, 'c'.repeat(64))
  await expect(selectImage(['--image'], source, trusted)).rejects.toThrow(
    'not from a trusted release key',
  )
})

test('a cached image whose digest is not the signed one is refused', () => {
  const other = `ghcr.io/hermitbox/hermitbox@sha256:${'d'.repeat(64)}`
  expect(() => requireReleaseDigest(pinned, [other])).toThrow('does not match')
  expect(() => requireReleaseDigest(pinned, [])).toThrow('does not match')
  expect(() =>
    requireReleaseDigest(pinned, [
      `ghcr.io/hermitbox/hermitbox@sha256:${signed}`,
    ]),
  ).not.toThrow()
})

test('an image the operator names is used as given, without the release manifest', async () => {
  expect(
    await selectImage(
      ['--image', 'localhost:5000/hermitbox:dev'],
      source,
      trusted,
    ),
  ).toEqual({
    reference: 'localhost:5000/hermitbox:dev',
    origin: 'operator',
  })
  process.env.HERMITBOX_IMAGE = 'registry.example/hermitbox:mine'
  expect(await selectImage(['--image'], source, trusted)).toEqual({
    reference: 'registry.example/hermitbox:mine',
    origin: 'operator',
  })
})

test('a release without a signed image digest is refused before any host setup runs', async () => {
  publish()
  const commands: string[][] = []
  const run = async (command: string[]) => {
    commands.push(command)
  }
  await expect(
    upImage(['--image', '--from-dir', source], 'localhost', run, trusted),
  ).rejects.toThrow('names no image')
  expect(commands).toEqual([])
})

test('the release image is pulled by its signed digest when Docker holds none', async () => {
  const commands: string[][] = []
  const held: Record<string, string[]> = {}
  const run = async (command: string[]) => {
    commands.push(command)
    held[command[2] as string] = [
      `ghcr.io/hermitbox/hermitbox@sha256:${signed}`,
    ]
  }
  await localImage(
    { reference: pinned, origin: 'release' },
    run,
    (image) => held[image],
  )
  expect(commands).toEqual([['docker', 'pull', pinned]])
})

test('an offline release image without its digest is refused with the way out', async () => {
  const offline = async () => {
    throw new Error('docker failed: no network')
  }
  const refusal = localImage(
    { reference: pinned, origin: 'release' },
    offline,
    () => undefined,
  )
  await expect(refusal).rejects.toThrow('classic image store keeps no digest')
  await expect(refusal).rejects.toThrow('name the loaded image after --image')
  const named = localImage(
    { reference: 'hermitbox:mine', origin: 'operator' },
    offline,
    () => undefined,
  )
  await expect(named).rejects.toThrow('docker failed: no network')
})
