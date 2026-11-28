// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The test engine's directories fit the limits of the engine they are handed to. Podman refuses a
 * runroot longer than 50 characters ("the specified runroot is longer than 50 characters"), and
 * setup-test-engine.sh puts it under GitHub's runner temp directory.
 *
 * Not for: the product's own paths, which the daemon checks where it makes them.
 */
import { expect, test } from 'bun:test'
import { join } from 'node:path'

/** Podman's limit on --runroot's length, from its own refusal. */
const PODMAN_RUNROOT_MAX = 50
/** RUNNER_TEMP on GitHub's hosted Linux runners. */
const RUNNER_TEMP = '/home/runner/work/_temp'

test('the podman runroot setup-test-engine.sh makes fits podman', async () => {
  const script = await Bun.file(join(import.meta.dir, 'setup-test-engine.sh')).text()
  const root = /^root="\$\{RUNNER_TEMP:\?\}(\/[^"]+)"$/m.exec(script)?.[1]
  expect(root).toBeDefined()
  const runroot = /--runroot "\$root(\/[^"]+)"/.exec(script)?.[1]
  expect(runroot).toBeDefined()
  const path = `${RUNNER_TEMP}${root?.replace('$engine', 'podman')}${runroot}`
  expect(path.length).toBeLessThanOrEqual(PODMAN_RUNROOT_MAX)
})
