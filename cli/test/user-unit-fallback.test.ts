// SPDX-License-Identifier: AGPL-3.0-only
/** Exercise ordinary-user installation against a manager which can prepare a unit but refuses
 * its activation. The private fixture supplies a staged release and a local health endpoint. */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HOST_MACHINE } from '../../control/src/bundle-release.ts'
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { createPrivateFile } from '../../deploy/image-state.ts'
import { processStart } from '../../deploy/supervisor-process.ts'
import * as bundles from '../src/bundle-install.ts'
import { writeClientConfig } from '../src/client-config.ts'
import { down } from '../src/down.ts'
import { upLocal } from '../src/up-local.ts'
import * as activate from '../src/up-local-activate.ts'
import * as inspect from '../src/up-local-check.ts'
import { acquireLifecycle } from '../src/up-local-lock.ts'
import * as network from '../src/up-local-network.ts'
import * as processes from '../src/up-local-process.ts'
import {
  type LocalInstallation,
  readInstallation,
  supervisor,
} from '../src/up-local-record.ts'
import * as locations from '../src/up-paths.ts'
import * as units from '../src/up-user-unit.ts'

function refusingManager() {
  const home = mkdtempSync(join(tmpdir(), 'hermitbox-unit-refusal-'))
  const paths = locations.userPaths({}, home)
  function installation() {
    const record = readInstallation(paths)
    if (!record) throw new Error('No installation record in the test home')
    return record
  }
  const bin = join(home, 'bin')
  const staged = join(home, 'stage')
  mkdirSync(bin)
  mkdirSync(join(staged, 'unpacked/bin'), { recursive: true })
  writeFileSync(join(staged, 'unpacked/bin/hermitboxd'), '')
  // A failed enable can leave the unit enabled. Simulate that partial state until disable returns.
  writeFileSync(
    join(bin, 'systemctl'),
    `#!/bin/sh
set -eu
cd "$(dirname "$0")"
printf '%s\\n' "$*" >> calls
case " $* " in
  *' show-environment '*) test ! -e offline ;;
  *' daemon-reload '*) exit 0 ;;
  *' enable '*)
    touch enabled
    if test -e gate; then
      read -r gate < gate
      touch "waiting-$gate"
      while ! test -e "resume-$gate" && ! test -e finished; do sleep 0.01; done
    fi
    if test -e accept; then exit 0; fi
    echo 'fixture refused activation' >&2; exit 1 ;;
  *' disable '*) test ! -e refuse-disable && rm -f enabled ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  )
  const previousPath = process.env.PATH
  process.env.PATH = `${bin}:${previousPath}`
  let healthChecks = 0
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      expect(new URL(request.url).pathname).toBe('/healthz')
      healthChecks++
      return new Response('ready')
    },
  })
  const children: Bun.Subprocess[] = []
  function start(record: LocalInstallation, ready: boolean) {
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        `await Bun.sleep(${MINUTE_MS})`,
        join(record.bundle, 'bin/hermitbox-image.real'),
      ],
      { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
    )
    children.push(child)
    createPrivateFile(
      join(paths.runtime, 'supervisor.json'),
      JSON.stringify({
        pid: child.pid,
        start: processStart(child.pid),
        bundle: record.bundle,
        state: paths.state,
        ready,
      }),
      true,
    )
    writeClientConfig(
      { url: record.apiUrl, key: 'fixture' },
      record.clientConfig,
    )
    return child
  }
  const on = { state: 'on' as const, evidence: 'fixture', action: '' }
  const spies = [
    spyOn(locations, 'userPaths').mockReturnValue(paths),
    spyOn(network, 'localPort').mockResolvedValue(
      Number(new URL(server.url).port),
    ),
    spyOn(inspect, 'inspectLocal').mockResolvedValue({
      tier: 'process',
      runtime: 'auto',
      engineSocket: undefined,
      probe: {
        architecture: 'x86_64',
        cLibrary: 'glibc',
        landlockAbi: 1,
        tiers: { process: on },
        capabilities: { 'user-session': on, linger: on },
      },
    }),
    spyOn(bundles, 'stageBundle').mockResolvedValue({
      temporary: staged,
      unpacked: join(staged, 'unpacked'),
      digest: 'a'.repeat(64),
      metadata: {
        architecture: HOST_MACHINE,
        version: HERMITBOX_VERSION,
        postgres: { major: '17', version: '17' },
        serviceUid: 1,
        serviceGid: 1,
      },
    }),
  ]
  const launch = spyOn(processes, 'launchBackground').mockImplementation(
    (record) => {
      expect(existsSync(join(bin, 'enabled'))).toBe(false)
      expect(() => acquireLifecycle(paths.operation)()).toThrow(
        'lifecycle operation is active',
      )
      expect(readInstallation(paths)?.userUnit).toBe(false)
      return start(record, true) as unknown as ReturnType<
        typeof processes.launchBackground
      >
    },
  )
  const summary = spyOn(activate, 'localSummary').mockResolvedValue(undefined)
  const follow = spyOn(processes, 'followLocal').mockImplementation(async () =>
    acquireLifecycle(paths.operation)(),
  )
  const installs: Promise<void>[] = []
  function up() {
    const install = upLocal([], 'user')
    installs.push(install)
    // A refused activation may finish while its peer is waiting at the manager.
    void install.catch(() => {})
    return install
  }
  async function gatedUp(gate: string) {
    writeFileSync(join(bin, 'gate'), `${gate}\n`)
    const completed = up()
    const deadline = Date.now() + 3 * SECOND_MS
    while (!existsSync(join(bin, `waiting-${gate}`))) {
      if (Date.now() >= deadline)
        throw new Error('The installer did not reach unit activation')
      await Bun.sleep(10)
    }
    return {
      completed,
      resume: () => writeFileSync(join(bin, `resume-${gate}`), ''),
    }
  }
  async function stoppedBackground() {
    writeFileSync(join(bin, 'offline'), '')
    await up()
    expect(installation().userUnit).toBe(false)
    await down(['--preset', 'user'])
    expect(supervisor(installation())).toBeUndefined()
    rmSync(join(bin, 'offline'))
    launch.mockClear()
    follow.mockClear()
    summary.mockClear()
    healthChecks = 0
  }
  function expectBackground() {
    expect(launch).toHaveBeenCalledTimes(1)
    // The installer returns once its background supervisor is ready; nothing follows it.
    expect(follow).not.toHaveBeenCalled()
    expect(healthChecks).toBeGreaterThan(0)
    expect(installation().userUnit).toBe(false)
    expect(supervisor(installation())).toMatchObject({
      pid: children.at(-1)?.pid,
      ready: true,
    })
    expect(summary.mock.calls[0]?.[1]).toMatch(/background/i)
  }
  async function close() {
    writeFileSync(join(bin, 'finished'), '')
    await Promise.allSettled(installs)
    for (const child of children)
      if (child.exitCode === null) child.kill('SIGKILL')
    await Promise.all(children.map((child) => child.exited))
    for (const spy of [...spies, launch, summary, follow]) spy.mockRestore()
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    server.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
  return {
    bin,
    installation,
    start,
    up,
    gatedUp,
    stoppedBackground,
    close,
    expectBackground,
    launch,
  }
}

let fixture: ReturnType<typeof refusingManager>
beforeEach(() => {
  fixture = refusingManager()
})
afterEach(() => fixture.close())

test('a fresh user install starts one background supervisor when unit activation is refused', async () => {
  await fixture.up()
  expect(fixture.installation().runtime).toBe('auto')
  fixture.expectBackground()
})

test('a background supervisor that never becomes ready is stopped', async () => {
  const ready = spyOn(processes, 'localReady').mockRejectedValue(
    new Error('fixture never became ready'),
  )
  try {
    await expect(fixture.up()).rejects.toThrow('fixture never became ready')
    expect(fixture.launch).toHaveBeenCalledTimes(1)
    const launched = fixture.launch.mock.results[0]?.value as Bun.Subprocess
    expect(await launched.exited).not.toBe(0)
    expect(launched.signalCode).toBe('SIGTERM')
  } finally {
    ready.mockRestore()
  }
})

test('refused unit cleanup keeps the managed record and prevents a background launch', async () => {
  writeFileSync(join(fixture.bin, 'refuse-disable'), '')
  await expect(fixture.up()).rejects.toThrow()
  expect(fixture.launch).not.toHaveBeenCalled()
  expect(fixture.installation().userUnit).toBe(true)
  expect(existsSync(join(fixture.bin, 'enabled'))).toBe(true)
})

test('a refused activation preserves a starting supervisor', async () => {
  const attempt = await fixture.gatedUp('first')
  const child = fixture.start(fixture.installation(), false)
  attempt.resume()
  await attempt.completed.catch(() => {})
  expect(fixture.launch).not.toHaveBeenCalled()
  expect(supervisor(fixture.installation())).toMatchObject({
    pid: child.pid,
    ready: false,
  })
  expect(readFileSync(join(fixture.bin, 'calls'), 'utf8')).not.toContain(
    ' disable ',
  )
})

test('down during refused activation keeps the fresh installation stopped', async () => {
  const attempt = await fixture.gatedUp('first')
  await down(['--preset', 'user'])
  attempt.resume()
  await attempt.completed.catch(() => {})
  expect(fixture.launch).not.toHaveBeenCalled()
})

test('a stopped background installation recovers from refused unit activation on its next up', async () => {
  await fixture.stoppedBackground()
  const previous = fixture.installation()
  await fixture.up()
  fixture.expectBackground()
  expect(fixture.installation().bundle).toBe(previous.bundle)
})

/** Record the stopped installation as release `version`, and lay out a second staged release
 * for the next `up` to take. */
function recordedAs(version: string) {
  const previous = fixture.installation()
  writeFileSync(
    join(previous.bundle, 'bundle.json'),
    JSON.stringify({ version, postgres: { major: '17', version: '17' } }),
  )
  createPrivateFile(
    join(previous.paths.config, 'installation.json'),
    `${JSON.stringify({ ...previous, version })}\n`,
    true,
  )
  const unpacked = join(previous.paths.home, 'stage/unpacked/bin')
  mkdirSync(unpacked, { recursive: true })
  writeFileSync(join(unpacked, 'hermitboxd'), '')
  return previous
}

test('up from a newer CLI installs its release over an older installation', async () => {
  await fixture.stoppedBackground()
  const previous = recordedAs('0.0.1')
  await fixture.up()
  fixture.expectBackground()
  const upgraded = fixture.installation()
  expect(upgraded.version).toBe(HERMITBOX_VERSION)
  expect(upgraded.bundle).not.toBe(previous.bundle)
  expect(upgraded.apiUrl).toBe(previous.apiUrl)
  expect(existsSync(previous.bundle)).toBe(true)
  expect(readFileSync(previous.paths.cli, 'utf8')).toContain(upgraded.bundle)
})

test('up from an older CLI keeps a newer installation', async () => {
  await fixture.stoppedBackground()
  const previous = recordedAs('999.0.0')
  await fixture.up()
  fixture.expectBackground()
  expect(fixture.installation().version).toBe('999.0.0')
  expect(fixture.installation().bundle).toBe(previous.bundle)
})

test('only the latest overlapping activation may recover the same background installation', async () => {
  await fixture.stoppedBackground()
  const older = await fixture.gatedUp('older')
  const newer = await fixture.gatedUp('newer')
  older.resume()
  await older.completed.catch(() => {})
  expect(fixture.launch).not.toHaveBeenCalled()
  expect(existsSync(join(fixture.bin, 'enabled'))).toBe(true)
  expect(readFileSync(join(fixture.bin, 'calls'), 'utf8')).not.toContain(
    ' disable ',
  )
  newer.resume()
  await newer.completed
  fixture.expectBackground()
})

test('refused activation preserves an installation previously served by the user manager', async () => {
  writeFileSync(join(fixture.bin, 'accept'), '')
  const first = await fixture.gatedUp('first')
  fixture.start(fixture.installation(), true)
  first.resume()
  await first.completed
  await down(['--preset', 'user'])
  expect(fixture.installation().userUnit).toBe(true)
  expect(supervisor(fixture.installation())).toBeUndefined()
  rmSync(join(fixture.bin, 'accept'))
  rmSync(join(fixture.bin, 'gate'))
  await expect(fixture.up()).rejects.toThrow('fixture refused activation')
  expect(fixture.launch).not.toHaveBeenCalled()
  expect(fixture.installation().userUnit).toBe(true)
  expect(existsSync(join(fixture.bin, 'enabled'))).toBe(true)
})

test('retry down after temporary cleanup refusal keeps an interrupted installation eligible', async () => {
  writeFileSync(join(fixture.bin, 'refuse-disable'), '')
  await expect(fixture.up()).rejects.toThrow()
  await expect(down(['--preset', 'user'])).rejects.toThrow(
    'Could not stop the Hermitbox user unit',
  )
  expect(existsSync(join(fixture.bin, 'enabled'))).toBe(true)
  rmSync(join(fixture.bin, 'refuse-disable'))
  await down(['--preset', 'user'])
  expect(existsSync(join(fixture.bin, 'enabled'))).toBe(false)
  await fixture.up()
  fixture.expectBackground()
})

test('a failed preparation does not erase interrupted activation eligibility', async () => {
  writeFileSync(join(fixture.bin, 'refuse-disable'), '')
  await expect(fixture.up()).rejects.toThrow()
  expect(existsSync(join(fixture.bin, 'enabled'))).toBe(true)
  rmSync(join(fixture.bin, 'refuse-disable'))
  const refusal = new Error('Could not write the user unit during preparation')
  const prepare = spyOn(units, 'prepareUserUnit').mockRejectedValueOnce(refusal)
  try {
    await expect(fixture.up()).rejects.toThrow(refusal.message)
  } finally {
    prepare.mockRestore()
  }
  await fixture.up()
  fixture.expectBackground()
})

test('offline preparation after partial enable must finish disabling the unit', async () => {
  writeFileSync(join(fixture.bin, 'refuse-disable'), '')
  await expect(fixture.up()).rejects.toThrow()
  writeFileSync(join(fixture.bin, 'offline'), '')
  await expect(fixture.up()).rejects.toThrow(
    'Could not stop the Hermitbox user unit',
  )
  expect(fixture.launch).not.toHaveBeenCalled()
  rmSync(join(fixture.bin, 'refuse-disable'))
  await fixture.up()
  fixture.expectBackground()
})

test('purge removes the managed user unit and reloads the systemd user manager', async () => {
  writeFileSync(join(fixture.bin, 'accept'), '')
  const first = await fixture.gatedUp('purge-reload')
  fixture.start(fixture.installation(), true)
  first.resume()
  await first.completed
  const unit = fixture.installation().paths.unit
  expect(existsSync(unit)).toBe(true)
  await down(['--preset', 'user', '--purge'])
  expect(existsSync(unit)).toBe(false)
  const calls = readFileSync(join(fixture.bin, 'calls'), 'utf8')
    .trim()
    .split('\n')
  const disableIndex = calls.findLastIndex((line) => line.includes(' disable '))
  const reloadIndex = calls.findLastIndex((line) =>
    line.includes(' daemon-reload'),
  )
  expect(disableIndex).toBeGreaterThan(-1)
  expect(reloadIndex).toBeGreaterThan(disableIndex)
})
