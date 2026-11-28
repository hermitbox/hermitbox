// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Names and paths the test scripts hand to the host fit that host's limits: podman refuses a
 * runroot longer than 50 characters, and Linux an interface name longer than 15 bytes. Both broke
 * once when the project's name grew.
 *
 * Not for: the product's own names, which the daemon makes within these limits where it makes them
 * (src/runtime/docker.rs, bridge_name).
 */
import { expect, test } from 'bun:test'
import { join } from 'node:path'

/** Podman's limit on --runroot's length, from its own refusal. */
const PODMAN_RUNROOT_MAX = 50
/** Linux's longest interface name: IFNAMSIZ, 16, less the closing NUL. */
const IFNAME_MAX = 15
/** RUNNER_TEMP on GitHub's hosted Linux runners. */
const RUNNER_TEMP = '/home/runner/work/_temp'

const root = join(import.meta.dir, '..')
const read = (path: string) => Bun.file(join(root, path)).text()

test('the podman runroot setup-test-engine.sh makes fits podman', async () => {
  const script = await read('scripts/setup-test-engine.sh')
  const directory = /^root="\$\{RUNNER_TEMP:\?\}(\/[^"]+)"$/m.exec(script)?.[1]
  const runroot = /--runroot "\$root(\/[^"]+)"/.exec(script)?.[1]
  expect(directory).toBeDefined()
  expect(runroot).toBeDefined()
  const path = `${RUNNER_TEMP}${directory?.replace('$engine', 'podman')}${runroot}`
  expect(path.length).toBeLessThanOrEqual(PODMAN_RUNROOT_MAX)
})

test('every interface a script or workflow adds has a name Linux takes', async () => {
  const tracked = Bun.spawnSync(['git', 'ls-files', '-z', '*.sh', '*.yml', '*.py'], { cwd: root })
    .stdout.toString()
    .split('\0')
    .filter(Boolean)
  const names: string[] = []
  for (const path of tracked) {
    const text = await read(path)
    const assigned = new Map([...text.matchAll(/^\s*(\w+)=([\w.-]+)\s*$/gm)].map((m) => [m[1], m[2]]))
    for (const line of text.matchAll(/ip (?:link|tuntap) add (?:dev |name )?("?\$?[\w.{}-]+"?)(.*)$/gm)) {
      const peer = /peer name ([\w.-]+)/.exec(line[2] ?? '')?.[1]
      for (const raw of [line[1], peer]) {
        if (!raw) continue
        const name = raw.replace(/"/g, '')
        const value = name.startsWith('$') ? assigned.get(name.replace(/[${}]/g, '')) : name
        expect(value, `${path}: ${name}`).toBeDefined()
        names.push(`${path}: ${value}`)
        expect((value ?? '').length, `${path}: ${value}`).toBeLessThanOrEqual(IFNAME_MAX)
      }
    }
  }
  expect(names.length).toBeGreaterThan(0)
})
