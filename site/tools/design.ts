// SPDX-License-Identifier: AGPL-3.0-only
/** The design system is vendored unchanged: every file under public/design-system/ and the built
 * copy must match design-system.lock.json byte for byte. Refresh the files and the lock together.
 * The pages link its stylesheets and script with their digest in the address (`designAsset`), so
 * the Worker can keep them for a year and a refresh still reaches every reader. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import pinned from '../design-system.lock.json' with { type: 'json' }
import { files } from './artifact.ts'
import { base } from './settings.ts'
import { site } from './sources.ts'

type Lock = { files: Record<string, string> }
const readLock = () =>
  JSON.parse(
    readFileSync(join(site, 'design-system.lock.json'), 'utf8'),
  ) as Lock
// Imported, not read, so the address helpers also work inside the bundled page components.
const { files: digests } = pinned as Lock

/** A vendored file's address, versioned by the first 12 hex digits of its pinned digest. The
 * fonts keep plain addresses: tokens.css names them relatively and is never edited. */
export function designAsset(file: string) {
  const digest = digests[file]
  if (!digest) throw new Error(`${file} is not in design-system.lock.json`)
  return `${base}design-system/${file}?v=${digest.slice(0, 12)}`
}
/** A vendored font's address, as tokens.css resolves it. */
export function designFont(file: string) {
  if (!digests[`fonts/${file}`])
    throw new Error(`fonts/${file} is not in design-system.lock.json`)
  return `${base}design-system/fonts/${file}`
}

export function checkDesignSystem(built: string) {
  const lock = readLock()
  const expected = Object.keys(lock.files).sort()
  for (const directory of [
    join(site, 'public/design-system'),
    join(built, 'design-system'),
  ]) {
    const found = files(directory).sort()
    if (JSON.stringify(found) !== JSON.stringify(expected))
      throw new Error(
        `${directory} holds other files than design-system.lock.json lists`,
      )
    for (const file of expected) {
      const digest = createHash('sha256')
        .update(readFileSync(join(directory, file)))
        .digest('hex')
      if (digest !== lock.files[file])
        throw new Error(
          `${directory}/${file} differs from the vendored design system`,
        )
    }
  }
}
