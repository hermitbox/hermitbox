// SPDX-License-Identifier: AGPL-3.0-only
/** The host installer can run the same release image under systemd. This operator path uses
 * the host engine and firewall; the image's ordinary process-tier start requires neither. The
 * release's own image is pulled, copied from and run only by the digest its signed manifest names. */
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { RELEASE_IMAGE_ENTRY } from '../../control/src/server-release.ts'
import { IMAGE_NODE_CONFIG } from '../../deploy/image-state.ts'
import nodeSchema from '../../openapi/node-writes.openapi.json'
import { installClientConfig } from './client-config.ts'
import { flags } from './sandbox.ts'
import { installBinary, releaseManifest } from './up-assets.ts'
import { writeChanged } from './up-files.ts'
import { configureHostRuntime, type InstallCommand } from './up-host.ts'
import { UP_FLAGS } from './up-preset.ts'

const flag = flags(UP_FLAGS)

const STATE = '/var/lib/hermitbox-image'
const RELEASE_IMAGE = 'ghcr.io/hermitbox/hermitbox'
type ImageChoice = { reference: string; origin: 'release' | 'operator' }
/** The image the operator named, after `--image` or in HERMITBOX_IMAGE, or this release's by its tag,
 * which `selectImage` pins to the signed digest before anything is pulled. */
export const imageChoice = (args: string[]): ImageChoice => {
  const next = args[args.indexOf('--image') + 1]
  const named =
    next && !next.startsWith('--') ? next : process.env.HERMITBOX_IMAGE
  const reference = named ?? `${RELEASE_IMAGE}:${HERMITBOX_VERSION}`
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(reference))
    throw new Error('Invalid image reference')
  return { reference, origin: named === undefined ? 'release' : 'operator' }
}
/** An operator's image as given; this release's only by the index digest its signed server
 * manifest names, never by what the registry or a cached tag says. */
export async function selectImage(
  args: string[],
  source?: string,
  trustedKeys?: string,
) {
  const choice = imageChoice(args)
  if (choice.origin === 'operator') return choice
  const digest = (await releaseManifest(source, trustedKeys)).get(
    RELEASE_IMAGE_ENTRY,
  )
  if (!digest)
    throw new Error(
      'The signed release names no image digest; name an image after --image',
    )
  return {
    reference: `${choice.reference}@sha256:${digest}`,
    origin: 'release',
  } satisfies ImageChoice
}
/** Refuses a local image that Docker does not hold under the release image's signed digest. */
export function requireReleaseDigest(
  reference: string,
  repoDigests: readonly string[],
) {
  const digest = reference.slice(reference.indexOf('@') + 1)
  if (
    !reference.startsWith(`${RELEASE_IMAGE}:`) ||
    !repoDigests.includes(`${RELEASE_IMAGE}@${digest}`)
  )
    throw new Error('The release image does not match its signed digest')
}
/** Docker's RepoDigests for `image`, or undefined when Docker holds no image under it. */
function repoDigests(image: string) {
  const local = Bun.spawnSync(
    ['docker', 'image', 'inspect', '--format', '{{json .RepoDigests}}', image],
    {
      stdout: 'pipe',
      stderr: 'ignore',
    },
  )
  if (local.exitCode !== 0) return undefined
  return (
    (JSON.parse(local.stdout.toString() || 'null') as string[] | null) ?? []
  )
}
/** Makes the chosen image local, pulling it when Docker holds none, and refuses this release's
 * image unless Docker holds it under the signed digest. */
export async function localImage(
  choice: ImageChoice,
  run: InstallCommand,
  inspect = repoDigests,
) {
  let digests = inspect(choice.reference)
  if (digests === undefined) {
    try {
      await run(['docker', 'pull', choice.reference])
    } catch (error) {
      if (choice.origin === 'operator') throw error
      throw new Error(
        "Docker holds no image under the release's signed digest, and pulling it failed. An image " +
          "loaded with docker load on Docker's classic image store keeps no digest: load an OCI " +
          "archive of the release image on Docker's containerd image store, or name the loaded image after --image",
        { cause: error },
      )
    }
    digests = inspect(choice.reference)
  }
  if (choice.origin === 'release')
    requireReleaseDigest(choice.reference, digests ?? [])
}
export function imageUnit(image: string) {
  return `[Unit]
Description=hermitbox release image
After=docker.service network-online.target
Requires=docker.service
[Service]
ExecStart=/usr/bin/docker run --rm --name hermitbox-image --network host --cap-add NET_ADMIN --env-file /etc/hermitbox/image.env --mount type=bind,source=${STATE},target=${STATE} --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock ${image}
ExecStop=/usr/bin/docker stop hermitbox-image
Restart=always
RestartSec=2
TimeoutStartSec=0
[Install]
WantedBy=multi-user.target
`
}
export async function upImage(
  args: string[],
  domain: string,
  run: InstallCommand,
  trustedKeys?: string,
) {
  // The image is chosen and its signed digest verified before anything on the host changes.
  const choice = await selectImage(
    args,
    flag.value(args, '--from-dir'),
    trustedKeys,
  )
  const { reference: image, origin } = choice
  for (const unit of ['hermitbox-control', 'hermitboxd'])
    if (
      Bun.spawnSync(['systemctl', 'is-active', '--quiet', unit]).exitCode === 0
    )
      throw new Error(
        'An existing binary installation is active; migrate its state before selecting the image installer',
      )
  await configureHostRuntime(run)
  for (const path of ['/etc/hermitbox', STATE]) {
    if (existsSync(path)) {
      const metadata = lstatSync(path)
      if (
        !metadata.isDirectory() ||
        metadata.uid !== 0 ||
        metadata.mode & 0o022
      )
        throw new Error('Unsafe image installation directory')
    }
    mkdirSync(path, { recursive: true, mode: path === STATE ? 0o711 : 0o700 })
  }
  await localImage(choice, run)
  const created = Bun.spawnSync(['docker', 'create', image], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (created.exitCode) throw new Error('Cannot inspect the release image')
  const id = created.stdout.toString().trim()
  try {
    const source = join('/etc/hermitbox', 'image-agent')
    await run([
      'docker',
      'cp',
      `${id}:/usr/local/lib/hermitbox/hermitbox-agent`,
      source,
    ])
    const target = nodeSchema['x-hermitbox-agent'].defaultBinary
    mkdirSync(dirname(target), { recursive: true, mode: 0o755 })
    installBinary(source, target)
    const daemon = join('/etc/hermitbox', 'image-hermitboxd')
    await run(['docker', 'cp', `${id}:/hermitboxd`, daemon])
    installBinary(daemon, '/usr/local/lib/hermitbox/hermitboxd-host')
  } finally {
    await run(['docker', 'rm', '-v', id])
  }
  const url = 'http://127.0.0.1:8080'
  const environment = {
    HERMITBOX_STATE_DIR: STATE,
    HERMITBOX_PUBLIC_DOMAIN: domain,
    HERMITBOX_PUBLIC_URL: process.env.HERMITBOX_PUBLIC_URL ?? url,
    ...(Object.fromEntries(
      Object.entries(process.env).filter(
        ([key, value]) =>
          value !== undefined &&
          (key === 'DATABASE_URL' ||
            key === 'HERMITBOX_BOOTSTRAP_API_KEY' ||
            key === 'HERMITBOX_HOSTING_PLATFORM' ||
            key === 'HERMITBOX_SITE_URL' ||
            /^S3_(ENDPOINT|BUCKET|ACCESS_KEY|SECRET_KEY)$/.test(key)),
      ),
    ) as Record<string, string>),
  }
  for (const value of Object.values(environment))
    if (/[\r\n]/.test(value))
      throw new Error('Image environment values must fit one line')
  const environmentChanged = writeChanged(
    '/etc/hermitbox/image.env',
    `${Object.entries(environment)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')}\n`,
    0o600,
  )
  const changed = writeChanged(
    '/etc/systemd/system/hermitbox-image.service',
    imageUnit(image),
    0o644,
  )
  await run(['systemctl', 'daemon-reload'])
  const active =
    Bun.spawnSync(['systemctl', 'is-active', '--quiet', 'hermitbox-image'])
      .exitCode === 0
  if (active && (changed || environmentChanged))
    await run(['systemctl', 'restart', 'hermitbox-image'])
  else await run(['systemctl', 'enable', '--now', 'hermitbox-image'])
  const deadline = Date.now() + 2 * MINUTE_MS
  let ready = false
  let lastStatus: number | undefined
  let lastError: string | undefined
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/healthz`)
      if (response.ok) {
        ready = true
        break
      }
      lastStatus = response.status
      lastError = undefined
    } catch (error) {
      lastError = error instanceof Error ? error.name : 'error'
    }
    await Bun.sleep(SECOND_MS)
  }
  if (!ready) {
    const detail = lastError
      ? ` (last ${lastError})`
      : lastStatus !== undefined
        ? ` (HTTP ${lastStatus})`
        : ''
    throw new Error(
      `Release image did not become healthy${detail}; inspect its service journal`,
    )
  }
  await run([
    '/usr/local/lib/hermitbox/hermitboxd-host',
    'reserve-ports',
    '--config',
    join(STATE, 'private', IMAGE_NODE_CONFIG),
  ])
  const privatePath = join(STATE, 'private', 'credentials.json')
  const metadata = lstatSync(privatePath)
  if (!metadata.isFile() || metadata.uid !== 0 || metadata.mode & 0o077)
    throw new Error('Unsafe image credentials')
  const key =
    process.env.HERMITBOX_BOOTSTRAP_API_KEY ||
    (JSON.parse(readFileSync(privatePath, 'utf8')) as { key: string }).key
  const credentialPath = installClientConfig({ url, key })
  const imageSource =
    origin === 'release'
      ? 'release digest, verified'
      : 'operator-chosen reference'
  console.log(JSON.stringify({ api: url, image, imageSource, credentialPath }))
  console.log('hermitbox run --image alpine:3.22 -- echo hello')
}
