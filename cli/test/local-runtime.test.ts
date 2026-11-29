// SPDX-License-Identifier: AGPL-3.0-only
/** Local preflight must honor an explicit runtime before installing any state. */
import { expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('user preflight refuses a requested container when the host has no engine', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hermitbox-runtime-'))
  try {
    const bin = join(home, 'bin')
    mkdirSync(bin)
    const probe = {
      architecture: 'x86_64',
      cLibrary: 'glibc',
      landlockAbi: 3,
      capabilities: {},
      tiers: {
        container: {
          state: 'off',
          evidence: 'No accessible engine',
          action: 'Start an engine',
        },
      },
    }
    writeFileSync(
      join(bin, 'hermitboxd'),
      `#!/bin/sh\necho '${JSON.stringify(probe)}'\n`,
      { mode: 0o700 },
    )
    writeFileSync(
      join(bin, 'hermitbox-agent'),
      `#!/bin/sh\necho '{"filesystem":true}'\n`,
      { mode: 0o700 },
    )
    const cli = new URL('../src/main.ts', import.meta.url).pathname
    const child = Bun.spawn(
      [process.execPath, cli, 'up', '--preset', 'user', '--preflight'],
      {
        env: {
          HOME: home,
          PATH: bin,
          HERMITBOX_BUNDLE_DIR: home,
          HERMITBOX_RUNTIME: 'container',
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const error = await new Response(child.stderr).text()
    expect(error).toContain('Container tier is unavailable')
    expect(await child.exited).toBe(1)
    expect(readdirSync(home)).toEqual(['bin'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a staged Wasm release must pass its runtime doctor before activation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hermitbox-staged-wasm-'))
  try {
    const bundle = join(root, 'bundle')
    const bin = join(bundle, 'bin')
    mkdirSync(bin, { recursive: true })
    const probe = {
      architecture: 'x86_64',
      cLibrary: 'glibc',
      tiers: {},
      capabilities: { 'separate-users': { state: 'on' } },
    }
    const report = {
      checks: [
        {
          name: 'wasm',
          status: 'fail',
          detail: 'distribution descriptor missing',
        },
      ],
    }
    writeFileSync(
      join(bin, 'hermitboxd'),
      `#!/bin/sh
case "$1" in
  probe) echo '${JSON.stringify(probe)}' ;;
  dev-certs) exit 0 ;;
  doctor) echo '${JSON.stringify(report)}'; exit 1 ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o700 },
    )
    writeFileSync(
      join(bin, 'hermitbox-agent'),
      `#!/bin/sh\necho '{"filesystem":false}'\n`,
      { mode: 0o700 },
    )
    const cli = new URL('../src/up-local-check.ts', import.meta.url).href
    const script = `const { inspectLocal } = await import(process.env.PROBE_MODULE);
      await inspectLocal('container', {bundle: process.env.HERMITBOX_BUNDLE_DIR, temporary: process.env.STAGE});`
    const env = {
      PATH: bin,
      HOME: root,
      PROBE_MODULE: cli,
      HERMITBOX_BUNDLE_DIR: bundle,
      HERMITBOX_RUNTIME: 'wasm',
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
    }
    const bootstrap = Bun.spawnSync([process.execPath, '-e', script], { env })
    expect(bootstrap.exitCode, bootstrap.stderr.toString()).toBe(0)
    const staged = Bun.spawnSync([process.execPath, '-e', script], {
      env: { ...env, STAGE: root },
    })
    expect(staged.stderr.toString()).toContain(
      'distribution descriptor missing',
    )
    expect(staged.exitCode).not.toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
