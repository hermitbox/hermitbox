// SPDX-License-Identifier: AGPL-3.0-only
/** The design system is vendored unchanged: every file under public/design-system/ and the built
 * copy must match design-system.lock.json byte for byte. Refresh the files and the lock together. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { files } from './artifact.ts'
import { site } from './sources.ts'

export function checkDesignSystem(built: string) {
  const lock = JSON.parse(
    readFileSync(join(site, 'design-system.lock.json'), 'utf8'),
  ) as {
    files: Record<string, string>
  }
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
