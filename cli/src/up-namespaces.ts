// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** The server preset's share of the process tier's namespaced mode: the release's helper unpacked
 * beside the agent, and, where Ubuntu's AppArmor rule refuses the helper a user namespace, the one
 * profile the installed hermitboxd names for exactly that helper, loaded. The rule itself, the profile's
 * text and whether a sandbox got its namespaces are hermitboxd's (src/runtime/process/namespaces.rs).
 * Not for the user preset, which can't load a profile and reports the mode off with the action. */
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import nodeSchema from '../../openapi/node-writes.openapi.json'
import { writeChanged } from './up-files.ts'

type Run = (args: string[]) => Promise<void>

/** Where the server preset keeps the helper's profile, the name the doctor's action gives it. */
export const NAMESPACE_PROFILE = '/etc/apparmor.d/hermitbox-namespaces'

/** Every entry an ordinary file or directory that only its owner can write, as the helper's own
 * check (namespaces::helper) holds bin/bwrap to. */
function ordinary(path: string) {
  const entry = lstatSync(path)
  if (!(entry.isFile() || entry.isDirectory()) || entry.mode & 0o022)
    throw new Error(
      'The namespace helper archive holds something other than protected files',
    )
  if (entry.isDirectory())
    for (const name of readdirSync(path)) ordinary(join(path, name))
}

/** The helper's path below the agent's directory, and the one directory the archive holds. */
const HELPER = nodeSchema['x-hermitbox-process'].namespaceHelper
const TOP = HELPER.split('/')[0] as string

/** Unpack the release's helper archive into the agent's directory, replacing the helper before it
 * whole. Whether it changed; the digest beside it says which archive is there. */
export async function installNamespaceHelper(
  archive: string,
  agentDirectory: string,
  run: Run,
) {
  const digest = new Bun.CryptoHasher('sha256')
    .update(readFileSync(archive))
    .digest('hex')
  const target = join(agentDirectory, TOP)
  const marker = join(agentDirectory, `.${TOP}.sha256`)
  if (
    existsSync(join(agentDirectory, HELPER)) &&
    existsSync(marker) &&
    readFileSync(marker, 'utf8') === digest
  )
    return false
  const staging = mkdtempSync(join(agentDirectory, `.${TOP}-`))
  try {
    await run([
      'tar',
      '-xzf',
      archive,
      '-C',
      staging,
      '--no-same-owner',
      '--same-permissions',
    ])
    if (
      readdirSync(staging).join() !== TOP ||
      !lstatSync(join(staging, HELPER), { throwIfNoEntry: false })?.isFile()
    )
      throw new Error(
        `The namespace helper archive is not one ${TOP} directory with ${HELPER}`,
      )
    ordinary(join(staging, TOP))
    if (existsSync(target)) renameSync(target, join(staging, 'replaced'))
    renameSync(join(staging, TOP), target)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  writeChanged(marker, digest, 0o644)
  return true
}

// Looked up in the PATH as it is now, not as it was when the process started.
const parser = () =>
  Bun.which('apparmor_parser', { PATH: process.env.PATH ?? '' })
const load = (profile: string) => ['apparmor_parser', '-r', profile]
const unload = (profile: string) => ['apparmor_parser', '-R', profile]

/** The server preset's undo step for the profile, from the same commands up runs. */
export const namespaceProfileUndo = (profile = NAMESPACE_PROFILE) =>
  `Where ${profile} exists: ${unload(profile).join(' ')}, then remove it`

/** Install, reload or remove the helper's profile as the installed hermitboxd says this host needs it.
 * Whether that changed what a new hermitboxd's probe finds. Without apparmor_parser nothing is loaded,
 * and the node's probe says the mode is off, why, and what would turn it on. */
export async function reconcileNamespaceProfile(
  hermitboxd: string,
  agent: string,
  run: Run,
  profile = NAMESPACE_PROFILE,
) {
  const asked = Bun.spawnSync(
    [hermitboxd, 'namespace-profile', '--agent', agent],
    { stderr: 'pipe' },
  )
  if (asked.exitCode !== 0)
    throw new Error(
      `hermitboxd could not name the namespace profile: ${asked.stderr}`,
    )
  const wanted = asked.stdout.toString()
  if (!wanted) {
    if (!existsSync(profile)) return false
    // One not loaded any more (unloaded by hand) refuses -R; either way the file goes, and the
    // profile, which only ever widened this helper, is gone by the next boot at the latest.
    if (parser())
      await run(unload(profile)).catch(
        () =>
          // Removing an absent profile on teardown is best-effort.
          undefined,
      )
    unlinkSync(profile)
    return true
  }
  if (!parser()) return false
  const changed = writeChanged(profile, wanted, 0o644)
  await run(load(profile))
  return changed
}
