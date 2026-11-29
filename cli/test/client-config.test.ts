// SPDX-License-Identifier: AGPL-3.0-only
/** Private CLI credential loading, atomic replacement and installer URL validation. */
import { expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readClientConfig, writeClientConfig } from '../src/client-config.ts'

test('client credentials stay private and refuse symlinks or public permissions', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hermitbox-client-'))
  const path = join(directory, 'config/client.json')
  try {
    expect(readClientConfig(path)).toBeUndefined()
    writeClientConfig({ url: 'http://127.0.0.1:8082', key: 'first' }, path)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readClientConfig(path)?.key).toBe('first')
    writeClientConfig({ url: 'http://127.0.0.1:8082', key: 'second' }, path)
    expect(readClientConfig(path)?.key).toBe('second')
    chmodSync(path, 0o644)
    expect(() => readClientConfig(path)).toThrow('owner-only')
    chmodSync(path, 0o600)
    const link = join(directory, 'link.json')
    symlinkSync(path, link)
    expect(() => readClientConfig(link)).toThrow()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
test('installer rejects URL userinfo disguised as a loopback port', async () => {
  const child = Bun.spawn(['sh', 'deploy/install.sh'], {
    env: {
      ...process.env,
      HERMITBOX_RELEASE_BASE_URL:
        'http://127.0.0.1:9876@external.invalid/release',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(code).not.toBe(0)
  expect(`${stdout}${stderr}`).toContain(
    'Loopback HTTP release URL needs a numeric port',
  )
})

// The installer's last step and the CLI's lookup each run in a process of their own, with only the
// environment given, as `sudo hermitbox up` and a later `hermitbox run` do.
const configModule = new URL('../src/client-config.ts', import.meta.url)
  .pathname
const sandboxModule = new URL('../src/sandbox.ts', import.meta.url).pathname
function runAs(env: Record<string, string>, script: string) {
  const child = Bun.spawnSync([process.execPath, '-e', script], {
    env: { PATH: process.env.PATH ?? '', ...env },
  })
  if (child.exitCode !== 0) throw new Error(child.stderr.toString())
  return child.stdout.toString().trim()
}
const install = (env: Record<string, string>, key: string) =>
  runAs(
    env,
    `const { installClientConfig } = await import(${JSON.stringify(configModule)})
     console.log(installClientConfig({ url: 'http://127.0.0.1:8082', key: ${JSON.stringify(key)} }))`,
  )
const cliKey = (env: Record<string, string>) =>
  runAs(
    env,
    `const { publicCredentials } = await import(${JSON.stringify(sandboxModule)})
     try { console.log(publicCredentials().key) } catch (error) { console.log(String(error)) }`,
  )

test('the CLI reads the credential the server installer wrote, with and without XDG_CONFIG_HOME', () => {
  const home = mkdtempSync(join(tmpdir(), 'hermitbox-home-'))
  const xdg = join(home, 'xdg')
  try {
    // No XDG_CONFIG_HOME on either side.
    expect(install({ HOME: home }, 'plain')).toBe(
      join(home, '.config/hermitbox/client.json'),
    )
    expect(cliKey({ HOME: home })).toBe('plain')
    // sudo dropped XDG_CONFIG_HOME, which the user's shell sets: the CLI finds ~/.config's file.
    expect(cliKey({ HOME: home, XDG_CONFIG_HOME: xdg })).toBe('plain')
    // The installer kept XDG_CONFIG_HOME: it writes there, and the CLI prefers that file.
    expect(install({ HOME: home, XDG_CONFIG_HOME: xdg }, 'xdg')).toBe(
      join(xdg, 'hermitbox/client.json'),
    )
    expect(cliKey({ HOME: home, XDG_CONFIG_HOME: xdg })).toBe('xdg')
    expect(cliKey({ HOME: home })).toBe('plain')
    // A relative XDG_CONFIG_HOME is ignored on both sides, as the XDG specification says.
    expect(
      install({ HOME: home, XDG_CONFIG_HOME: 'relative' }, 'relative'),
    ).toBe(join(home, '.config/hermitbox/client.json'))
    expect(cliKey({ HOME: home, XDG_CONFIG_HOME: 'relative' })).toBe('relative')
    // HERMITBOX_CONFIG names the only file read: a missing one never falls back to another.
    const named = join(home, 'named/client.json')
    expect(cliKey({ HOME: home, HERMITBOX_CONFIG: named })).toContain(
      'Run hermitbox up',
    )
    expect(install({ HOME: home, HERMITBOX_CONFIG: named }, 'named')).toBe(
      named,
    )
    expect(
      cliKey({ HOME: home, HERMITBOX_CONFIG: named, XDG_CONFIG_HOME: xdg }),
    ).toBe('named')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
