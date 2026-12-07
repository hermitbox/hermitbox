// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Stage the authenticated server release before any asset is executed, installed or unpacked. */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { releaseAsset } from '../../control/src/bundle-release.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { RELEASE_SIGNATURE_BYTES } from '../../control/src/release-signature.ts'
import {
  type CLIENT_RELEASE_FILES,
  OPTIONAL_RELEASE_FILES,
  parseServerManifest,
  RELEASE_FILES,
  serverManifestName,
} from '../../control/src/server-release.ts'
import {
  downloadReleaseAsset,
  hashFile,
  MAX_MANIFEST_BYTES,
  MAX_RELEASE_ASSET_BYTES,
  releaseBase,
  stageLocalAsset,
} from './bundle-download.ts'
import { verifyReleaseSignature } from './bundle-trust.ts'
import { writeChanged } from './up-files.ts'

export {
  OPTIONAL_RELEASE_FILES,
  RELEASE_FILES,
} from '../../control/src/server-release.ts'

export const FLEET_HANDOUT_DIR = '/opt/hermitbox/fleet'
export const FLEET_HERMITBOXD_BIN = `${FLEET_HANDOUT_DIR}/hermitboxd`

type Stage = (remote: string, plain: string, limit: number) => Promise<string>

function stager(dir: string, source?: string): Stage {
  const base = releaseBase()
  return async (remote, plain, limit) => {
    const target = join(dir, plain)
    if (source) await stageLocalAsset(source, remote, plain, target, limit)
    else await downloadReleaseAsset(base, remote, target, limit)
    return target
  }
}

/** This machine's signed server manifest, verified against the release keys: each row's sha256. */
async function signedManifest(stage: Stage, trustedKeys?: string) {
  const name = serverManifestName(process.arch)
  const paths = [
    await stage(name, name, MAX_MANIFEST_BYTES),
    await stage(`${name}.sig`, `${name}.sig`, RELEASE_SIGNATURE_BYTES),
  ]
  // The bytes verified are the bytes parsed.
  const [manifest, signature] = paths.map((path) => readFileSync(path)) as [
    Buffer,
    Buffer,
  ]
  for (const path of paths) unlinkSync(path)
  verifyReleaseSignature(
    'Server asset manifest',
    manifest,
    signature,
    trustedKeys,
  )
  return parseServerManifest(manifest, HERMITBOX_VERSION, process.arch)
}

async function stageServerFiles(
  dir: string,
  source?: string,
  trustedKeys?: string,
) {
  const stage = stager(dir, source)
  const sums = await signedManifest(stage, trustedKeys)
  for (const file of [...RELEASE_FILES, ...OPTIONAL_RELEASE_FILES]) {
    const remote = releaseAsset(file)
    const digest = sums.get(remote)
    if (!digest) continue // The signed manifest can omit optional assets.
    const target = await stage(remote, file, MAX_RELEASE_ASSET_BYTES)
    if ((await hashFile(target)) !== digest)
      throw new Error(`Release asset ${remote} failed SHA256 verification`)
  }
  return dir
}

/** The verified server manifest alone, from `source` or the release, with no asset staged. */
export async function releaseManifest(source?: string, trustedKeys?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-release-'))
  try {
    return await signedManifest(stager(dir, source), trustedKeys)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * One file the CLI takes from the release when it needs it (`CLIENT_RELEASE_FILES`), authenticated
 * the same way as the server's: this machine's manifest checked against the compiled release keys,
 * then the file's bytes against the manifest's sha256. Its bytes, or a refusal that says why;
 * nothing unauthenticated is returned.
 */
export async function releaseClientFile(
  file: (typeof CLIENT_RELEASE_FILES)[number],
  source?: string,
  trustedKeys?: string,
) {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-release-'))
  try {
    const stage = stager(dir, source)
    const sums = await signedManifest(stage, trustedKeys)
    const remote = releaseAsset(file)
    const digest = sums.get(remote)
    if (!digest)
      throw new Error(
        `Release ${HERMITBOX_VERSION}'s signed manifest lists no ${remote}; a newer hermitbox carries it`,
      )
    const target = await stage(remote, file, MAX_RELEASE_ASSET_BYTES)
    if ((await hashFile(target)) !== digest)
      throw new Error(
        `Release asset ${remote} failed SHA256 verification against the signed manifest`,
      )
    return new Uint8Array(readFileSync(target))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The caller owns the private directory. Only authenticated assets are returned under their plain names. */
export async function releaseFiles(source?: string, trustedKeys?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-release-'))
  try {
    return await stageServerFiles(dir, source, trustedKeys)
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

export async function withServerRelease<T>(
  source: string | undefined,
  stagingParent: string,
  install: (assets: string) => Promise<T>,
) {
  const dir = mkdtempSync(join(stagingParent, 'hermitbox-release-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  const interrupted = (signal: NodeJS.Signals) => {
    try {
      cleanup()
    } finally {
      // once() already removed this handler. Deliver the default termination when we owned the signal.
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
    }
  }
  process.once('SIGINT', interrupted)
  process.once('SIGTERM', interrupted)
  try {
    return await install(await stageServerFiles(dir, source))
  } finally {
    process.off('SIGINT', interrupted)
    process.off('SIGTERM', interrupted)
    cleanup()
  }
}

/** Reconcile only the installer's discovery path. Explicit vm.bundle paths are configured separately. */
export function installVmDescriptor(assets: string, target: string) {
  const installed = lstatSync(target, { throwIfNoEntry: false })
  if (installed && !installed.isFile())
    throw new Error('The managed VM descriptor must be a regular file')
  const descriptor = join(assets, 'vm-bundle.json')
  if (existsSync(descriptor))
    return writeChanged(target, readFileSync(descriptor), 0o444)
  if (!installed) return false
  unlinkSync(target)
  return true
}
export function installBinary(source: string, target: string) {
  const wanted = readFileSync(source)
  if (existsSync(target) && readFileSync(target).equals(wanted)) return false
  mkdirSync(join(target, '..'), { recursive: true })
  copyFileSync(source, `${target}.next`)
  chmodSync(`${target}.next`, 0o755)
  renameSync(`${target}.next`, target)
  return true
}
