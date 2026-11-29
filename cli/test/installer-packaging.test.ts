// SPDX-License-Identifier: AGPL-3.0-only
/** Verify the release installer rendered from packaged bytes. Fixtures stop before extraction or execution. */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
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

const selections = [
  ['x86_64', 'server', 'hermitbox'],
  ['x86_64', 'user', 'hermitbox-bootstrap-linux-x64.tar.gz'],
  ['aarch64', 'server', 'hermitbox-linux-arm64'],
  ['arm64', 'container', 'hermitbox-bootstrap-linux-arm64.tar.gz'],
] as const
const version = '1.2.3-test.4'
let directory: string
let commands: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hermitbox-installer-packaging-'))
  commands = join(directory, 'commands')
  mkdirSync(commands)
  for (const [, , asset] of selections)
    writeFileSync(join(directory, asset), `fixture bytes for ${asset}\n`)
  const stub = (name: string, body: string) =>
    writeFileSync(join(commands, name), `#!/bin/sh\nset -eu\n${body}\n`, {
      mode: 0o755,
    })
  stub(
    'uname',
    'case "$1" in -s) echo Linux;; -m) echo "$MACHINE";; *) exit 1;; esac',
  )
  stub(
    'curl',
    `while [ "$#" -gt 0 ]; do
  case "$1" in https://*) url=$1;; -o) shift; output=$1;; esac
  shift
done
echo "$url" >> "$HOME/requests"
cp "$HOME/$(basename "$url")" "$output"`,
  )
  // The shell has verified the file when it reaches either of these calls.
  // Stop here so none of the inert assets can be made executable or unpacked.
  stub('chmod', 'exit 41')
  stub('tar', 'exit 42')
})

afterEach(() => rmSync(directory, { recursive: true, force: true }))

function render(...assets: string[]) {
  return Bun.spawnSync([
    'sh',
    'deploy/render-installer.sh',
    directory,
    version,
    ...assets,
  ]).exitCode
}

function run(machine: string, preset: string) {
  return Bun.spawnSync(['sh', join(directory, 'install.sh')], {
    env: {
      HOME: directory,
      MACHINE: machine,
      PATH: `${commands}:${process.env.PATH}`,
      HERMITBOX_PRESET: preset,
      HERMITBOX_NO_UP: '1',
    },
  })
}

test('a release installer verifies each packaged asset for the target machine and preset', () => {
  expect(render()).toBe(0)
  const installer = readFileSync(join(directory, 'install.sh'), 'utf8')
  for (const [machine, preset, asset] of selections) {
    const digest = createHash('sha256')
      .update(readFileSync(join(directory, asset)))
      .digest('hex')
    expect(installer).toContain(digest)
    expect(run(machine, preset).exitCode).toBe(preset === 'server' ? 41 : 42)
    const url = `https://github.com/hermitbox/hermitbox/releases/download/v${version}/${asset}`
    expect(readFileSync(join(directory, 'requests'), 'utf8')).toBe(`${url}\n`)
    rmSync(join(directory, 'requests'))
  }
})

test('an installer started without HOME takes the home directory of its account entry', () => {
  expect(render()).toBe(0)
  const home = join(directory, 'account-home')
  mkdirSync(home)
  for (const [, , asset] of selections)
    writeFileSync(join(home, asset), `fixture bytes for ${asset}\n`)
  writeFileSync(
    join(commands, 'getent'),
    `#!/bin/sh\n[ "$1 $2" = "passwd $(id -u)" ] && echo "hermitbox:x:$2:$2::${home}:/bin/sh"\n`,
    { mode: 0o755 },
  )
  const environment = (machine: string) => ({
    MACHINE: machine,
    PATH: `${commands}:${process.env.PATH}`,
    HERMITBOX_PRESET: 'server',
    HERMITBOX_NO_UP: '1',
  })
  const started = Bun.spawnSync(['sh', join(directory, 'install.sh')], {
    env: environment('x86_64'),
  })
  expect(started.exitCode).toBe(41)
  expect(readFileSync(join(home, 'requests'), 'utf8')).toContain('/hermitbox\n')
  writeFileSync(join(commands, 'getent'), '#!/bin/sh\nexit 2\n', {
    mode: 0o755,
  })
  const homeless = Bun.spawnSync(['sh', join(directory, 'install.sh')], {
    env: environment('x86_64'),
  })
  expect(homeless.exitCode).toBe(1)
  expect(homeless.stderr.toString()).toContain(
    'hermitbox installation needs HOME',
  )
})

test('release packaging requires all assets before writing the installer', () => {
  rmSync(join(directory, 'hermitbox-bootstrap-linux-arm64.tar.gz'))
  expect(render()).not.toBe(0)
  expect(existsSync(join(directory, 'install.sh'))).toBe(false)
})

test('a preview installer only enables assets explicitly included in its build', () => {
  expect(render('hermitbox')).toBe(0)
  const omitted = run('x86_64', 'user')
  expect(omitted.exitCode).not.toBe(0)
  expect(omitted.stderr.toString()).toContain('checksum')
  expect(existsSync(join(directory, 'requests'))).toBe(false)
  expect(run('x86_64', 'server').exitCode).toBe(41)
})
