// SPDX-License-Identifier: AGPL-3.0-only
/** Server release asset names and the exact bytes signed separately for each version and machine. */
import { RELEASE_MACHINES, releaseAsset } from './bundle-release.ts'
import { BOOTSTRAP_SIGNATURE_ASSET } from './join-bootstrap.ts'
import { isReleaseVersion } from './release-version.ts'

/** The process tier's namespace helper, unpacked beside hermitbox-agent (deploy/namespace-archive.sh). */
export const NAMESPACE_HELPER_ASSET = 'hermitbox-namespaces.tar.gz'
export const RELEASE_FILES = [
  'hermitboxd',
  'hermitbox-agent',
  NAMESPACE_HELPER_ASSET,
  'hermitboxd.sig',
  BOOTSTRAP_SIGNATURE_ASSET,
  'hermitbox-control',
  'hermitbox-edge',
  'hermitbox-control-assets.tar.gz',
] as const
/** The whole agentOS distribution the wasm tier runs, as release.yml packs it from the release
 * image; only x86_64 has one, so other machines' manifests leave it out. */
export const AGENTOS_ASSET = 'agentos.tar.gz'
export const OPTIONAL_RELEASE_FILES = ['vm-bundle.json', AGENTOS_ASSET] as const
/** The hermitbox-db Worker that `hermitbox db link cloudflare` uploads to the user's own Cloudflare
 * account (`integrations/postgres/scripts/bundle.ts`); the same bytes under every machine's name. */
export const DB_WORKER_ASSET = 'hermitbox-db.bundle'
/** Files the signed manifest lists for the CLI to fetch when it needs one; a server install never
 * stages them. A release before one existed simply leaves its row out. */
export const CLIENT_RELEASE_FILES = [DB_WORKER_ASSET] as const
/** The manifest's row for the release image's multi-architecture index: the hex of its sha256
 * digest, which names an image in the registry rather than a file in the release. */
export const RELEASE_IMAGE_ENTRY = 'hermitbox-image.index'
export const serverManifestName = (arch: string) =>
  `hermitbox-server-assets-linux-${arch}.sha256`

export function serverManifest(
  version: string,
  arch: string,
  hashes: ReadonlyMap<string, string>,
) {
  if (!isReleaseVersion(version) || !Object.hasOwn(RELEASE_MACHINES, arch))
    throw new Error('Invalid server asset release version or architecture')
  const required = RELEASE_FILES.map((name) => releaseAsset(name, arch))
  const optional = OPTIONAL_RELEASE_FILES.map((name) =>
    releaseAsset(name, arch),
  )
  const client = CLIENT_RELEASE_FILES.map((name) => releaseAsset(name, arch))
  const names = [
    ...required,
    ...optional.filter((name) => hashes.has(name)),
    ...client.filter((name) => hashes.has(name)),
    ...(hashes.has(RELEASE_IMAGE_ENTRY) ? [RELEASE_IMAGE_ENTRY] : []),
  ]
  const rows = names.map((name) => {
    const digest = hashes.get(name)
    if (!digest || !/^[a-f0-9]{64}$/.test(digest))
      throw new Error(`Invalid server asset digest for ${name}`)
    return `${digest}  ${name}\n`
  })
  if (hashes.size !== names.length)
    throw new Error('Unexpected server release asset')
  return `hermitbox server assets\n${version}\n${arch}\n${rows.join('')}`
}

export function parseServerManifest(
  bytes: Uint8Array,
  version: string,
  arch: string,
) {
  const manifest = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes)
  const hashes = new Map<string, string>()
  for (const row of manifest.split('\n').slice(3, -1)) {
    const match = /^([a-f0-9]{64}) {2}([\w.-]+)$/.exec(row)
    if (!match) throw new Error('Invalid server release asset manifest')
    hashes.set(match[2] as string, match[1] as string)
  }
  // Rebuilding the signed statement checks completeness, duplicate rows, version and machine together.
  if (serverManifest(version, arch, hashes) !== manifest)
    throw new Error('Server release manifest mismatch')
  return hashes
}
