// SPDX-License-Identifier: AGPL-3.0-only
/** Privately stage a signature-verified host release, then move it into its digest directory.
 * State, credentials and the active installation record are not changed here. */
import {
  chmodSync,
  cpSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { HOST_MACHINE } from '../../control/src/bundle-release.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { bundleFiles } from './bundle-download.ts'
import { verifyBundleSignature } from './bundle-trust.ts'
import { formatBytes, streamProgress } from './progress.ts'
import { type LocalPaths, ownedPath } from './up-paths.ts'

export type BundleMetadata = {
  version: string
  architecture: string
  postgres: { major: string; version: string }
  serviceUid: number
  serviceGid: number
}
/** How much of the archive is read, and inflated, at a time. */
const CHUNK_BYTES = 1024 ** 2
/** One line of `tar -tv`: an ordinary file or directory, its mode, owner, size, date and time,
 * then its name as tar quotes it. Links, devices and any line in another shape do not match. */
const LISTED = /^[d-][rwx-]{9}\s+\S+\s+\d+\s+\S+\s+\S+ (.+)$/
/** One pass of tar over `archive`, inflated here: Bun's zlib is faster than tar's gzip, and the
 * share of the archive read can be shown. */
async function tarPass(
  archive: string,
  args: string[],
  read: (bytes: number) => void,
) {
  let bytes = 0
  const source = createReadStream(archive, { highWaterMark: CHUNK_BYTES })
  source.on('data', (chunk) => {
    bytes += chunk.length
    read(bytes)
  })
  let failure: Error | undefined
  const inflated = source
    .on('error', (error) => {
      failure = error
    })
    .pipe(createGunzip({ chunkSize: CHUNK_BYTES }))
    .on('error', (error) => {
      failure = error
    })
  const child = Bun.spawn(['tar', ...args, '-f', '-'], {
    stdin: Readable.toWeb(inflated) as unknown as ReadableStream,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  // tar stops reading at the archive's end marker and closes its input, which aborts the rest of
  // the stream (the gzip trailer, record padding); that is no failure when tar itself succeeded.
  const aborted =
    failure?.name === 'AbortError' ||
    (failure as NodeJS.ErrnoException | undefined)?.code === 'ABORT_ERR'
  if (failure && !(aborted && status === 0))
    throw new Error(`Host bundle could not be read: ${failure.message}`)
  return { stdout, stderr, status }
}
/** Check every entry of the archive, then extract it. Each pass inflates the archive once:
 * the listing gives each entry's type and name together, so nothing is extracted from an archive
 * with a link, a special file, an absolute path or a `..` component. */
export async function unpackArchive(
  archive: string,
  unpacked: string,
  what = 'Host bundle',
  [title, finished] = ['Unpacking the host bundle', 'Unpacked the host bundle'],
) {
  const size = statSync(archive).size
  const step = streamProgress().step(title, finished)
  try {
    const advance = (pass: number, detail: string) => (bytes: number) =>
      step.advance((pass + bytes / size) / 2, detail)
    const listing = await tarPass(
      archive,
      ['-tv'],
      advance(0, 'checking every entry'),
    )
    const entries = listing.stdout.trimEnd().split('\n')
    if (listing.status)
      throw new Error(
        `${what} could not be listed: ${listing.stderr.trim() || `tar exited ${listing.status}`}`,
      )
    if (entries.some((entry) => !LISTED.test(entry)))
      throw new Error(
        `${what} permits only ordinary files and directories; links and special modes are refused`,
      )
    if (
      entries.some((entry) => {
        const name = LISTED.exec(entry)?.[1] as string
        return name.startsWith('/') || name.split('/').includes('..')
      })
    )
      throw new Error(`${what} contains an unsafe archive path`)
    const extract = await tarPass(
      archive,
      ['--no-same-owner', '-x', '-C', unpacked],
      advance(1, 'writing files'),
    )
    if (extract.status)
      throw new Error(
        `${what} extraction failed: ${extract.stderr.trim() || `tar exited ${extract.status}`}`,
      )
    step.done(`${entries.length} entries, ${formatBytes(size)}`)
  } catch (error) {
    step.fail()
    throw error
  }
}
export async function stageBundle(
  paths: LocalPaths,
  options: {
    source?: string
    trustedKeys?: string
    version?: string
    base?: string
  } = {},
) {
  if (process.getuid?.() !== 0) ownedPath(paths.cache, paths.home)
  mkdirSync(paths.cache, { recursive: true, mode: 0o700 })
  const temporary = mkdtempSync(join(paths.cache, 'bundle-'))
  try {
    // Kept between runs, so a download that stopped resumes. The lifecycle lock is held.
    const files = await bundleFiles(
      temporary,
      options.source,
      options.base,
      join(paths.cache, 'downloads'),
    )
    const version = options.version ?? HERMITBOX_VERSION
    const signed = streamProgress().step(
      'Verifying the release signature',
      'Verified the release signature',
    )
    try {
      verifyBundleSignature(
        version,
        files.digest,
        files.signature,
        options.trustedKeys,
      )
    } catch (error) {
      signed.fail()
      throw error
    }
    signed.done(`Hermitbox ${version}`)
    const unpacked = join(temporary, 'unpacked')
    mkdirSync(unpacked, { mode: 0o700 })
    await unpackArchive(files.archive, unpacked)
    const vm = join(unpacked, 'bin/vm-bundle.json')
    if (existsSync(vm)) {
      if (!lstatSync(vm).isFile())
        throw new Error('Signed VM descriptor must be a regular file')
      // tar applies the caller's umask; the verified VM pin has one canonical readonly mode.
      chmodSync(vm, 0o444)
    }
    const metadata = JSON.parse(
      readFileSync(join(unpacked, 'bundle.json'), 'utf8'),
    ) as BundleMetadata
    if (
      metadata.version !== version ||
      metadata.architecture !== HOST_MACHINE ||
      !Number.isSafeInteger(metadata.serviceUid) ||
      metadata.serviceUid <= 0 ||
      !Number.isSafeInteger(metadata.serviceGid) ||
      metadata.serviceGid <= 0
    )
      throw new Error('Host bundle metadata does not match this release')
    return { temporary, unpacked, digest: files.digest, metadata }
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true })
    throw error
  }
}
export function retainBundle(
  paths: LocalPaths,
  staged: Awaited<ReturnType<typeof stageBundle>>,
) {
  const directory = join(paths.data, 'releases')
  if (process.getuid?.() !== 0) ownedPath(directory, paths.home)
  const mode = process.getuid?.() === 0 ? 0o755 : 0o700
  mkdirSync(directory, { recursive: true, mode })
  if (process.getuid?.() === 0) chmodSync(directory, mode)
  // Every staging operation has a new directory even when a preview reuses the release version.
  const bundle = join(directory, `${staged.digest}-${crypto.randomUUID()}`)
  try {
    renameSync(staged.unpacked, bundle)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    // The cache and data XDG directories may live on different filesystems.
    const next = `${bundle}.next`
    try {
      cpSync(staged.unpacked, next, {
        recursive: true,
        errorOnExist: true,
        force: false,
      })
      renameSync(next, bundle)
    } finally {
      rmSync(next, { recursive: true, force: true })
    }
  }
  chmodSync(bundle, mode)
  rmSync(staged.temporary, { recursive: true, force: true })
  return bundle
}
