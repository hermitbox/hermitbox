// SPDX-License-Identifier: AGPL-3.0-only
/** Bind the published server binaries, signatures and data, and the release image's index digest
 * when given, to one release and architecture. */
import { createPrivateKey, sign } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hashFile } from '../../cli/src/bundle-download.ts'
import { RELEASE_MACHINES, releaseAsset } from '../src/bundle-release.ts'
import { HERMITBOX_VERSION } from '../src/generated/release.ts'
import {
  OPTIONAL_RELEASE_FILES,
  RELEASE_FILES,
  RELEASE_IMAGE_ENTRY,
  serverManifest,
  serverManifestName,
} from '../src/server-release.ts'

const [directory, privateKey, arch, image] = process.argv.slice(2)
// The release image's index digest, when given; a malformed one is undefined and refused.
const index = image === undefined ? '' : /^sha256:([a-f0-9]{64})$/.exec(image)?.[1]
if (!directory || !privateKey || !Object.hasOwn(RELEASE_MACHINES, arch) || index === undefined)
  throw new Error('server-sign.ts <artifact-directory> <private-key-file> <x64|arm64> [sha256:<image index>]')
const key = createPrivateKey(readFileSync(privateKey))
if (key.asymmetricKeyType !== 'ed25519') throw new Error('Server releases require an Ed25519 signing key')
const hashes = new Map<string, string>()
const optional = OPTIONAL_RELEASE_FILES.filter((file) =>
  existsSync(join(directory, releaseAsset(file, arch))),
)
for (const file of [...RELEASE_FILES, ...optional]) {
  const name = releaseAsset(file, arch)
  hashes.set(name, await hashFile(join(directory, name)))
}
if (index) hashes.set(RELEASE_IMAGE_ENTRY, index)
const manifest = Buffer.from(serverManifest(HERMITBOX_VERSION, arch, hashes))
const path = join(directory, serverManifestName(arch))
const signature = sign(null, manifest, key)
writeFileSync(path, manifest)
writeFileSync(`${path}.sig`, signature)
console.log(path)
