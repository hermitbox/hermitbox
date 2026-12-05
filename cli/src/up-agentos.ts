// SPDX-License-Identifier: AGPL-3.0-only
/** The server preset's agentOS distribution, so its node serves the wasm tier as the user preset's
 * does: the release's signed archive, checked entry by entry, unpacked beside the installed one
 * and swapped in whole. Not for verifying the distribution itself, which the node does each time
 * it probes, and not for releases without the archive, where the wasm tier stays off and doctor
 * says why. */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { join } from 'node:path'
import { AGENTOS_ASSET } from '../../control/src/server-release.ts'
import { hashFile } from './bundle-download.ts'
import { unpackArchive } from './bundle-install.ts'
import { writeChanged } from './up-files.ts'

/** The archive's digest, kept beside the distribution it unpacked to. */
const STAMP = '.archive.sha256'

/** Install the release's agentOS at `target` when the release has one and it differs from the
 * installed one. Returns whether anything changed. */
export async function installAgentos(assets: string, target: string) {
  const archive = join(assets, AGENTOS_ASSET)
  if (!existsSync(archive)) return false
  const digest = await hashFile(archive)
  const stamp = join(target, STAMP)
  if (existsSync(stamp) && readFileSync(stamp, 'utf8') === digest) return false
  const next = `${target}.next`
  const old = `${target}.old`
  rmSync(next, { recursive: true, force: true })
  rmSync(old, { recursive: true, force: true })
  mkdirSync(next, { recursive: true, mode: 0o755 })
  try {
    await unpackArchive(archive, next, 'The agentOS archive', [
      'Installing agentOS for wasm sandboxes',
      'Installed agentOS for wasm sandboxes',
    ])
    writeChanged(join(next, STAMP), digest, 0o644)
    // The node never sees half of one distribution and half of another.
    if (existsSync(target)) renameSync(target, old)
    try {
      renameSync(next, target)
    } catch (error) {
      // The installed distribution goes back rather than being lost with `old`.
      if (existsSync(old)) renameSync(old, target)
      throw error
    }
  } finally {
    rmSync(next, { recursive: true, force: true })
    rmSync(old, { recursive: true, force: true })
  }
  return true
}
