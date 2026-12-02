// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Lay out the CLI's npm packages from stand-in binaries, install them as npm
 * would, and run the launcher: it must find this machine's binary and pass on
 * its arguments, standard streams and exit. Not a test of the real binary.
 */
import { expect, test } from 'bun:test'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { layOut, type Platform, packageName, platforms } from '../npm/packages'

const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

function stand(dir: string, label: string) {
  const path = join(dir, label)
  writeFileSync(
    path,
    `#!/bin/sh\necho "${label} $*"\nread line\necho "stdin $line"\nexit 7\n`,
  )
  return path
}

test('the CLI packages name each platform and run the binary npm installed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-npm-cli-'))
  try {
    const binaries = {
      'linux-x64': stand(dir, 'x64'),
      'linux-arm64': stand(dir, 'arm64'),
    }
    const out = join(dir, 'out')
    layOut('1.2.3', binaries, out)

    const cli = read(join(out, 'cli', 'package.json'))
    expect(cli.name).toBe('@hermitbox/cli')
    expect(cli.version).toBe('1.2.3')
    expect(cli.bin).toEqual({ hermitbox: 'hermitbox.js' })
    expect(cli.repository.url).toBe(
      'git+https://github.com/hermitbox/hermitbox.git',
    )
    expect(cli.optionalDependencies).toEqual({
      '@hermitbox/cli-linux-x64': '1.2.3',
      '@hermitbox/cli-linux-arm64': '1.2.3',
    })
    for (const [platform, { os, cpu }] of Object.entries(platforms)) {
      const pkg = join(out, `cli-${platform}`)
      const manifest = read(join(pkg, 'package.json'))
      expect(manifest.name).toBe(packageName(platform as Platform))
      expect(manifest.version).toBe('1.2.3')
      expect(manifest.os).toEqual([os])
      expect(manifest.cpu).toEqual([cpu])
      expect(manifest.files).toEqual(['hermitbox'])
      expect(statSync(join(pkg, 'hermitbox')).mode & 0o111).toBe(0o111)
    }

    // npm's layout: the platform package beside the launcher's package.
    const modules = join(dir, 'node_modules', '@hermitbox')
    mkdirSync(modules, { recursive: true })
    cpSync(join(out, 'cli'), join(modules, 'cli'), { recursive: true })
    const platform = `${process.platform}-${process.arch}`
    if (!(platform in platforms)) return
    cpSync(join(out, `cli-${platform}`), join(modules, `cli-${platform}`), {
      recursive: true,
    })
    const run = Bun.spawnSync(
      [process.execPath, join(modules, 'cli', 'hermitbox.js'), 'mcp', '--x'],
      { stdin: Buffer.from('hello\n') },
    )
    const label = platform === 'linux-x64' ? 'x64' : 'arm64'
    expect(run.stdout.toString()).toBe(`${label} mcp --x\nstdin hello\n`)
    expect(run.exitCode).toBe(7)

    rmSync(join(modules, `cli-${platform}`), { recursive: true })
    const missing = Bun.spawnSync([
      process.execPath,
      join(modules, 'cli', 'hermitbox.js'),
    ])
    expect(missing.exitCode).not.toBe(0)
    expect(missing.stderr.toString()).toContain(`@hermitbox/cli-${platform}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
