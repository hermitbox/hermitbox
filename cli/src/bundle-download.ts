// SPDX-License-Identifier: AGPL-3.0-only
/** Bounded release downloads, private copies of offline release files, and digest checks.
 * Every file is checked from its private copy; this module never activates a bundle or opens a
 * public listener. */
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  constants,
  createWriteStream,
  existsSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { StatusCodes } from 'http-status-codes'
import { HOST_BUNDLE } from '../../control/src/bundle-release.ts'
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'

// A staging budget, not an expected artifact size. Signed release contents determine extraction.
export const MAX_RELEASE_ASSET_BYTES = 1024 ** 3
export const MAX_MANIFEST_BYTES = 64 * 1024
export const releaseBase = () =>
  process.env.HERMITBOX_RELEASE_BASE_URL ??
  `https://github.com/hermitbox/hermitbox/releases/download/v${HERMITBOX_VERSION}`
export async function selectedRelease(upgrading: boolean, source?: string) {
  if (source || !upgrading || process.env.HERMITBOX_RELEASE_BASE_URL) {
    const file = source && join(source, 'VERSION')
    const version =
      file && existsSync(file)
        ? readFileSync(file, 'utf8').trim()
        : HERMITBOX_VERSION
    if (!/^\d+\.\d+\.\d+$/.test(version))
      throw new Error('Invalid release version')
    return { version, base: releaseBase() }
  }
  const response = await fetch(
    'https://api.github.com/repos/hermitbox/hermitbox/releases/latest',
    {
      headers: { accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(MINUTE_MS),
    },
  )
  if (!response.ok)
    throw new Error(
      'The latest release could not be resolved; current state was kept',
    )
  const release = (await response.json()) as { tag_name?: string }
  const version = /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name ?? '')?.[1]
  if (!version)
    throw new Error(
      'The latest release has an unsupported version; current state was kept',
    )
  return {
    version,
    base: `https://github.com/hermitbox/hermitbox/releases/download/v${version}`,
  }
}
function secure(url: URL, loopback: boolean) {
  return (
    !url.username &&
    !url.password &&
    (url.protocol === 'https:' ||
      (loopback && url.protocol === 'http:' && url.hostname === '127.0.0.1'))
  )
}
/** A refusal that another try would only repeat: a missing asset, a budget, a transport. */
class Refused extends Error {}
export const DOWNLOAD_ATTEMPTS = 3
/** Download one release asset, trying again after a connection that failed or was reset and after
 * a 5xx or 429 answer; a refusal and an existing target are final. */
export async function downloadReleaseAsset(
  base: string,
  name: string,
  target: string,
  maximum: number,
  pause = SECOND_MS,
) {
  const origin = new URL(base)
  const loopback =
    origin.protocol === 'http:' && origin.hostname === '127.0.0.1'
  if (!secure(origin, loopback))
    throw new Error(
      'Release downloads require HTTPS or loopback HTTP artifacts',
    )
  for (let attempt = 1; ; attempt++) {
    let created = false
    try {
      return await downloadOnce(
        `${base}/${name}`,
        name,
        target,
        maximum,
        loopback,
        () => {
          created = true
        },
      )
    } catch (error) {
      if (
        error instanceof Refused ||
        (error as NodeJS.ErrnoException).code === 'EEXIST' ||
        attempt === DOWNLOAD_ATTEMPTS
      )
        throw error
      // Only a partial file this attempt created exclusively is removed; anything else stays.
      if (created) rmSync(target, { force: true })
      await Bun.sleep(pause * attempt)
    }
  }
}
async function downloadOnce(
  url: string,
  name: string,
  target: string,
  maximum: number,
  loopback: boolean,
  created: () => void,
) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(5 * MINUTE_MS),
  })
  if (!response.ok || !response.body) {
    const transient =
      response.status >= StatusCodes.INTERNAL_SERVER_ERROR ||
      response.status === StatusCodes.TOO_MANY_REQUESTS
    const Failure = transient ? Error : Refused
    throw new Failure(`Release asset ${name} unavailable`)
  }
  if (!secure(new URL(response.url), loopback))
    throw new Refused('Release redirect left its secure transport')
  // Opened before any byte is read, so a failure after this point is known to own the file.
  const output = createWriteStream(target, { flags: 'wx', mode: 0o600 })
  await once(output, 'open')
  created()
  await pipeline(
    response.body,
    async function* (source) {
      let bytes = 0
      for await (const chunk of source) {
        bytes += chunk.byteLength
        if (bytes > maximum)
          throw new Refused(`Release asset ${name} exceeds the staging budget`)
        yield chunk
      }
    },
    output,
  )
}
/** Copy one offline release file, bounded and never through a link, so a source directory another
 * account can write cannot change it after it is checked. */
export async function stageLocalAsset(
  source: string,
  remote: string,
  plain: string,
  target: string,
  limit: number,
) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const opened = (name: string) =>
    open(join(source, name), flags).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ELOOP')
        throw new Error(`Release asset ${remote} must be a regular file`)
      throw error
    })
  const handle = await opened(remote).catch((error: NodeJS.ErrnoException) => {
    // Single-machine offline directories may keep release assets under their plain names.
    if (remote === plain || error.code !== 'ENOENT') throw error
    return opened(plain)
  })
  try {
    const stat = await handle.stat()
    if (!stat.isFile())
      throw new Error(`Release asset ${remote} must be a regular file`)
    if (stat.size > limit)
      throw new Error(`Release asset ${remote} exceeds the staging budget`)
    await pipeline(
      handle.createReadStream({ end: limit - 1 }),
      createWriteStream(target, { flags: 'wx', mode: 0o600 }),
    )
  } finally {
    await handle.close()
  }
}
export async function hashFile(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk)
  return hash.digest('hex')
}
/** Stage the host bundle's files in the caller's private directory, from the release or from an
 * offline source, and return the private archive whose digest was checked. */
export async function bundleFiles(
  directory: string,
  source?: string,
  base = releaseBase(),
) {
  for (const [name, limit] of [
    ['SHA256SUMS', MAX_MANIFEST_BYTES],
    [`${HOST_BUNDLE}.sig`, MAX_MANIFEST_BYTES],
    [HOST_BUNDLE, MAX_RELEASE_ASSET_BYTES],
  ] as const) {
    const target = join(directory, name)
    if (source) await stageLocalAsset(source, name, name, target, limit)
    else await downloadReleaseAsset(base, name, target, limit)
  }
  const expected = readFileSync(join(directory, 'SHA256SUMS'), 'utf8')
    .split('\n')
    .flatMap((line) => {
      const entry = /^([a-f0-9]{64}) [ *](.+)$/.exec(line)
      return entry?.[2] === HOST_BUNDLE ? [entry[1] as string] : []
    })
  const archive = join(directory, HOST_BUNDLE)
  const digest = await hashFile(archive)
  if (expected.length !== 1 || digest !== expected[0])
    throw new Error('Host bundle SHA256 verification failed')
  return {
    archive,
    digest,
    signature: readFileSync(join(directory, `${HOST_BUNDLE}.sig`)),
  }
}
