// SPDX-License-Identifier: AGPL-3.0-only
/** Makes a storage image local before its unit starts, from whichever of its registries answers.
 * Not for the units themselves (`up-units.ts`) or the release image (`up-image.ts`). */
import { SECOND_MS } from '../../control/src/durations.ts'
import type { InstallCommand } from './up-host.ts'
import { STORAGE_IMAGES } from './up-units.ts'

/** Waits between rounds of pulls: a registry's per-minute quota clears within them. */
const PULL_WAITS_MS = [2, 5, 10, 20, 40].map((s) => s * SECOND_MS)

const held = (docker: string, image: string) =>
  Bun.spawnSync([docker, 'image', 'inspect', image], {
    stdout: 'ignore',
    stderr: 'ignore',
  }).exitCode === 0

/**
 * The reference of `name`'s image Docker holds, pulled when it holds none: each round asks every
 * source in order, and rounds repeat with growing waits. One Docker already holds wins, so a
 * reinstall keeps its unit as it was.
 */
export async function localStorageImage(
  name: keyof typeof STORAGE_IMAGES,
  docker: string,
  run: InstallCommand,
  options: {
    holds?: (image: string) => boolean
    waits?: readonly number[]
  } = {},
) {
  const sources: readonly string[] = STORAGE_IMAGES[name]
  if (!sources.length) throw new Error(`No ${name} image is pinned`)
  const holds = options.holds ?? ((image) => held(docker, image))
  const local = sources.find(holds)
  if (local) return local
  const failures: string[] = []
  for (const wait of [...(options.waits ?? PULL_WAITS_MS), undefined]) {
    for (const image of sources)
      try {
        await run([docker, 'pull', '-q', image])
        return image
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error))
      }
    if (wait === undefined) break
    await Bun.sleep(wait)
  }
  throw new Error(
    `Docker could not pull the ${name} image from ${sources.join(' or ')}: ${failures.at(-1)}`,
  )
}
