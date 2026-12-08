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
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { StatusCodes } from 'http-status-codes'
import { HOST_BUNDLE } from '../../control/src/bundle-release.ts'
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import {
  compareReleaseVersion,
  isNightlyVersion,
  isReleaseVersion,
  newerRelease,
  type ReleaseChannel,
} from '../../control/src/release-version.ts'
import {
  formatBytes,
  formatDuration,
  type Progress,
  streamProgress,
} from './progress.ts'

export { newerRelease, type ReleaseChannel }

// A staging budget, not an expected artifact size. Signed release contents determine extraction.
export const MAX_RELEASE_ASSET_BYTES = 1024 ** 3
export const MAX_MANIFEST_BYTES = 64 * 1024
export const releaseBase = () =>
  process.env.HERMITBOX_RELEASE_BASE_URL ??
  `https://github.com/hermitbox/hermitbox/releases/download/v${HERMITBOX_VERSION}`
export async function selectedRelease(
  upgrading: boolean,
  source?: string,
  channel: ReleaseChannel = 'stable',
) {
  if (source || !upgrading || process.env.HERMITBOX_RELEASE_BASE_URL) {
    const file = source && join(source, 'VERSION')
    const version =
      file && existsSync(file)
        ? readFileSync(file, 'utf8').trim()
        : HERMITBOX_VERSION
    if (!isReleaseVersion(version)) throw new Error('Invalid release version')
    return { version, base: releaseBase() }
  }
  if (channel === 'nightly') {
    const response = await fetch(
      'https://api.github.com/repos/hermitbox/hermitbox/releases?per_page=30',
      {
        headers: { accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(MINUTE_MS),
      },
    )
    if (!response.ok)
      throw new Error(
        'The latest nightly release could not be resolved; current state was kept',
      )
    const releases = (await response.json()) as Array<{
      tag_name?: string
      prerelease?: boolean
      draft?: boolean
    }>
    const nightlies = releases
      .filter((entry) => !entry.draft && entry.prerelease)
      .map((entry) => /^v(.+)$/.exec(entry.tag_name ?? '')?.[1])
      .filter((version): version is string =>
        Boolean(version && isNightlyVersion(version)),
      )
    if (nightlies.length === 0)
      throw new Error(
        'No nightly release is published yet; current state was kept',
      )
    const stables = releases
      .filter((entry) => !entry.draft && !entry.prerelease)
      .map((entry) => /^v(\d+\.\d+\.\d+)$/.exec(entry.tag_name ?? '')?.[1])
      .filter((version): version is string => Boolean(version))
    const version = [...nightlies, ...stables].sort((a, b) =>
      compareReleaseVersion(b, a),
    )[0] as string
    return {
      version,
      base: `https://github.com/hermitbox/hermitbox/releases/download/v${version}`,
    }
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
/** A failure this module named that another attempt may get past. */
class Transient extends Error {}
/** An attempt that ended because no byte arrived for the stall limit. */
class Stalled extends Transient {}
/** Consecutive attempts that may fail without a byte of progress before the download gives up. */
export const DOWNLOAD_ATTEMPTS = 3
/** How long a transfer may go without a byte before its attempt ends. A slow line still sends
 * bytes; a stalled one sends none. The transfer as a whole has no time limit. */
export const DOWNLOAD_STALL_MS = MINUTE_MS
/** Transfers smaller than this report no progress lines of their own. */
const PROGRESS_MIN_BYTES = 1000 ** 2

export type DownloadOptions = {
  /** The pause before a retry, multiplied by the number of failures in a row. */
  pause?: number
  /** How long the transfer may go without a byte before an attempt ends. */
  stall?: number
  progress?: Progress
  /** What a terminal calls the file while it arrives, in place of its name. */
  label?: string
  /** A private path that keeps an incomplete download between runs. It must name its content
   * (a digest), since it is resumed without asking the server whether it changed. Whole, it
   * becomes `target`. */
  partial?: string
}
/** What one download knows across its attempts. */
type Download = {
  url: string
  name: string
  file: string
  maximum: number
  loopback: boolean
  stall: number
  progress: Progress
  label?: string
  /** The file is this download's to append to, truncate or remove. */
  owned: boolean
  /** The ETag or Last-Modified the first answer gave, sent with a range as If-Range. */
  validator?: string
  total?: number
  /** The server sent a content coding despite asking for none: fetch decodes it, so the
   * answer's lengths and ranges do not count the bytes written, and nothing is resumed. */
  encoded?: boolean
}
const sizeOf = (path: string) =>
  statSync(path, { throwIfNoEntry: false })?.size ?? 0

/** Download one release asset. An attempt ends when no byte arrives for the stall limit or the
 * connection fails, and the next resumes with a Range request where the server allows it. It
 * gives up after DOWNLOAD_ATTEMPTS failures in a row that brought no byte; a refusal and an
 * existing target are final. The caller verifies the whole file against its digest. */
export async function downloadReleaseAsset(
  base: string,
  name: string,
  target: string,
  maximum: number,
  options: DownloadOptions = {},
) {
  const origin = new URL(base)
  const loopback =
    origin.protocol === 'http:' && origin.hostname === '127.0.0.1'
  if (!secure(origin, loopback))
    throw new Error(
      'Release downloads require HTTPS or loopback HTTP artifacts',
    )
  const file = options.partial ?? target
  if (options.partial && existsSync(target))
    throw Object.assign(new Error(`${target} already exists`), {
      code: 'EEXIST',
    })
  const download: Download = {
    url: `${base}/${name}`,
    name,
    file,
    maximum,
    loopback,
    stall: options.stall ?? DOWNLOAD_STALL_MS,
    progress: options.progress ?? streamProgress(),
    label: options.label,
    owned: options.partial !== undefined && existsSync(file),
  }
  const pause = options.pause ?? SECOND_MS
  if (download.owned)
    download.progress.note(`Resuming ${name} from ${formatBytes(sizeOf(file))}`)
  for (let failures = 0; ; ) {
    const before = download.owned ? sizeOf(file) : 0
    try {
      await downloadOnce(download)
      break
    } catch (error) {
      if (
        error instanceof Refused ||
        (error as NodeJS.ErrnoException).code === 'EEXIST'
      ) {
        if (download.owned) rmSync(file, { force: true })
        throw error
      }
      const after = download.owned ? sizeOf(file) : 0
      failures = after > before ? 1 : failures + 1
      const reason = (error as Error).message
      if (failures >= DOWNLOAD_ATTEMPTS)
        throw new Error(
          `${reason}. ${DOWNLOAD_ATTEMPTS} attempts in a row made no progress; ` +
            `${formatBytes(after)}${download.total ? ` of ${formatBytes(download.total)}` : ''} arrived. ` +
            `Check this machine's network, proxy or VPN, then run the command again` +
            (options.partial ? '; it resumes where it stopped' : ''),
          { cause: error },
        )
      download.progress.note(
        `${reason}; trying again (${failures} of ${DOWNLOAD_ATTEMPTS} without progress)`,
      )
      await Bun.sleep(pause * failures)
    }
  }
  if (options.partial) {
    if (existsSync(target))
      throw Object.assign(new Error(`${target} already exists`), {
        code: 'EEXIST',
      })
    renameSync(options.partial, target)
  }
}
/** One request, resumed from the bytes the file already holds where there are any. */
async function downloadOnce(download: Download) {
  const { name, file, maximum, progress, label } = download
  const host = new URL(download.url).host
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let bytes = download.owned && !download.encoded ? sizeOf(file) : 0
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(
      () =>
        controller.abort(
          new Stalled(
            `The download of ${name} from ${host} stalled: no data for ${formatDuration(download.stall)}`,
          ),
        ),
      download.stall,
    )
  }
  arm()
  try {
    // Lengths and ranges count the bytes of the representation asked for: the file itself.
    const headers: Record<string, string> = { 'accept-encoding': 'identity' }
    if (bytes > 0) {
      headers.range = `bytes=${bytes}-`
      if (download.validator) headers['if-range'] = download.validator
    }
    const response = await fetch(download.url, {
      headers,
      signal: controller.signal,
    })
    if (
      response.status === StatusCodes.REQUESTED_RANGE_NOT_SATISFIABLE &&
      bytes > 0
    ) {
      // The server no longer has these bytes' file: the next attempt starts again.
      await response.body?.cancel()
      truncateSync(file)
      throw new Transient(`${host} refused to resume ${name}`)
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      const transient =
        response.status >= StatusCodes.INTERNAL_SERVER_ERROR ||
        response.status === StatusCodes.TOO_MANY_REQUESTS
      const Failure = transient ? Transient : Refused
      throw new Failure(
        `Release asset ${name} unavailable: ${host} answered ${response.status}`,
      )
    }
    if (!secure(new URL(response.url), download.loopback))
      throw new Refused('Release redirect left its secure transport')
    const resumed = response.status === StatusCodes.PARTIAL_CONTENT
    const coding = response.headers.get('content-encoding') ?? 'identity'
    if (coding !== 'identity') {
      download.encoded = true
      if (resumed) {
        await response.body.cancel()
        truncateSync(file)
        throw new Transient(`${host} resumed ${name} in ${coding} encoding`)
      }
    }
    if (resumed) {
      const range = /^bytes (\d+)-\d+\/(\d+|\*)$/.exec(
        response.headers.get('content-range') ?? '',
      )
      if (Number(range?.[1]) !== bytes) {
        await response.body.cancel()
        truncateSync(file)
        throw new Transient(`${host} resumed ${name} at the wrong place`)
      }
      if (range?.[2] !== '*') download.total = Number(range?.[2])
    } else {
      bytes = 0
      const length = response.headers.get('content-length')
      download.total =
        length === null || download.encoded ? undefined : Number(length)
      const etag = response.headers.get('etag')
      download.validator =
        (etag && !etag.startsWith('W/') ? etag : undefined) ??
        response.headers.get('last-modified') ??
        undefined
    }
    if (download.total !== undefined && download.total > maximum) {
      await response.body.cancel()
      throw new Refused(`Release asset ${name} exceeds the staging budget`)
    }
    const shown = (download.total ?? maximum) >= PROGRESS_MIN_BYTES
    // Opened before any byte is read, so a failure after this point is known to own the file.
    const output = createWriteStream(file, {
      flags: download.owned ? (resumed ? 'a' : 'w') : 'wx',
      mode: 0o600,
    })
    await once(output, 'open')
    download.owned = true
    const started = performance.now()
    const from = bytes
    if (shown) progress.transfer(name, bytes, download.total, label)
    await pipeline(
      response.body,
      async function* (source) {
        for await (const chunk of source) {
          arm()
          bytes += chunk.byteLength
          if (bytes > maximum)
            throw new Refused(
              `Release asset ${name} exceeds the staging budget`,
            )
          if (shown) progress.transfer(name, bytes, download.total, label)
          yield chunk
        }
      },
      output,
    )
    if (download.total !== undefined && bytes !== download.total)
      throw new Transient(
        `The connection to ${host} closed early during ${name}`,
      )
    if (shown)
      progress.transferred(
        name,
        bytes - from,
        performance.now() - started,
        label,
      )
  } catch (error) {
    const reason = controller.signal.reason
    if (controller.signal.aborted && reason instanceof Stalled) throw reason
    if (
      error instanceof Refused ||
      error instanceof Transient ||
      (error as NodeJS.ErrnoException).code === 'EEXIST'
    )
      throw error
    throw new Error(
      `The connection to ${host} failed during ${name} (${(error as Error).message})`,
      { cause: error },
    )
  } finally {
    clearTimeout(timer)
  }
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
export async function hashFile(path: string, read?: (bytes: number) => void) {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of Bun.file(path).stream()) {
    hash.update(chunk)
    bytes += chunk.byteLength
    read?.(bytes)
  }
  return hash.digest('hex')
}
/** Make `path` a directory only this account can use. Anything else found there, a link
 * included, is removed (a link, not what it points to) and the directory made again. */
function privateDirectory(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (
    entry &&
    !(
      entry.isDirectory() &&
      entry.uid === process.getuid?.() &&
      (entry.mode & 0o077) === 0
    )
  )
    rmSync(path, { recursive: true, force: true })
  if (!existsSync(path)) mkdirSync(path, { mode: 0o700 })
  const made = lstatSync(path)
  if (!made.isDirectory() || (made.mode & 0o077) !== 0)
    throw new Error(`${path} must be a private directory`)
}
/** The SHA256SUMS row for `name`, if it has exactly one. */
function expectedDigest(sums: string, name: string) {
  const rows = sums.split('\n').flatMap((line) => {
    const entry = /^([a-f0-9]{64}) [ *](.+)$/.exec(line)
    return entry?.[2] === name ? [entry[1] as string] : []
  })
  return rows.length === 1 ? rows[0] : undefined
}
/** Stage the host bundle's files in the caller's private directory, from the release or from an
 * offline source, and return the private archive whose digest was checked. An archive download
 * that stops is kept in `resume`, a private directory, named by its expected digest, and the next
 * call resumes it; partial archives of other digests there are removed. */
export async function bundleFiles(
  directory: string,
  source?: string,
  base = releaseBase(),
  resume?: string,
) {
  const progress = streamProgress()
  for (const [name, limit] of [
    ['SHA256SUMS', MAX_MANIFEST_BYTES],
    [`${HOST_BUNDLE}.sig`, MAX_MANIFEST_BYTES],
    [HOST_BUNDLE, MAX_RELEASE_ASSET_BYTES],
  ] as const) {
    const target = join(directory, name)
    if (source) {
      await stageLocalAsset(source, name, name, target, limit)
      continue
    }
    const digest =
      name === HOST_BUNDLE &&
      expectedDigest(readFileSync(join(directory, 'SHA256SUMS'), 'utf8'), name)
    let partial: string | undefined
    if (resume && digest) {
      privateDirectory(resume)
      partial = `${HOST_BUNDLE}.${digest}.partial`
      // Entries are removed, never followed: a link goes, its target stays.
      for (const entry of readdirSync(resume, { withFileTypes: true }))
        if (entry.name !== partial || !entry.isFile())
          rmSync(join(resume, entry.name), { recursive: true, force: true })
      partial = join(resume, partial)
    }
    await downloadReleaseAsset(base, name, target, limit, {
      progress,
      partial,
      label: name === HOST_BUNDLE ? 'the host bundle' : undefined,
    })
  }
  const expected = expectedDigest(
    readFileSync(join(directory, 'SHA256SUMS'), 'utf8'),
    HOST_BUNDLE,
  )
  const archive = join(directory, HOST_BUNDLE)
  const checking = progress.step(
    'Checking the host bundle',
    'Checked the host bundle',
  )
  const size = statSync(archive).size
  const digest = await hashFile(archive, (bytes) =>
    checking.advance(bytes / size, 'SHA-256'),
  ).catch((error) => {
    checking.fail()
    throw error
  })
  if (digest !== expected) {
    checking.fail()
    throw new Error('Host bundle SHA256 verification failed')
  }
  checking.done('SHA-256 matches the release')
  return {
    archive,
    digest,
    signature: readFileSync(join(directory, `${HOST_BUNDLE}.sig`)),
  }
}
