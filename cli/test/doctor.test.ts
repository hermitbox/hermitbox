// SPDX-License-Identifier: AGPL-3.0-only
/** The installed CLI discovers its protected bundle's probe without requiring a PATH edit. */
import { expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test.each([false, true])(
  'doctor runs the bundled probe once with owned configuration present: %s',
  async (configured) => {
    const home = mkdtempSync(join(tmpdir(), 'hermitbox-doctor-'))
    const bundle = join(home, 'bundle')
    mkdirSync(join(bundle, 'bin'), { recursive: true })
    const configDir = join(home, 'config/hermitbox')
    const config = join(configDir, 'hermitboxd.toml')
    if (configured) {
      mkdirSync(configDir, { recursive: true, mode: 0o700 })
      writeFileSync(config, '', { mode: 0o600 })
    }
    const calls = join(bundle, 'calls')
    writeFileSync(
      join(bundle, 'bin/hermitboxd'),
      '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HERMITBOX_PROBE_CALLS"\nif [ "$2" = --help ]; then echo --config; else printf "bundle-probe %s\\n" "$*"; fi\n',
      { mode: 0o700 },
    )
    try {
      const source = new URL('../src/doctor.ts', import.meta.url).pathname
      const child = Bun.spawn(
        [
          process.execPath,
          '-e',
          `import {doctor} from ${JSON.stringify(source)}; await doctor(['--json'])`,
        ],
        {
          env: {
            ...process.env,
            HOME: home,
            BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
            XDG_CONFIG_HOME: join(home, 'config'),
            HERMITBOX_BUNDLE_DIR: bundle,
            HERMITBOX_PROBE_CALLS: calls,
            HERMITBOX_HERMITBOXD_BIN: undefined,
            HERMITBOX_LOCAL_CONFIG_DIR: undefined,
            HERMITBOX_STATE_DIR: undefined,
            PATH: '/usr/bin:/bin',
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      const [code, out, error] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(code).toBe(0)
      expect(error).toBe('')
      const command = configured
        ? `probe --json --config ${config}\n`
        : 'probe --json\n'
      expect(out).toBe(`bundle-probe ${command}`)
      expect(readFileSync(calls, 'utf8')).toBe(command)
      expect(readdirSync(home).sort()).toEqual(
        configured ? ['bundle', 'config'] : ['bundle'],
      )
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  },
)

test('doctor explains node and edge measurements and keeps the operator bearer at control', async () => {
  const auth: (string | null)[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => {
      auth.push(request.headers.get('authorization'))
      return new Response(
        '# TYPE hermitboxd_issues gauge\nhermitboxd_issues 2\nhermitbox_edge_version_lag 1\n',
      )
    },
  })
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        'cli/src/main.ts',
        'doctor',
        '--metrics',
        new URL('metrics', server.url).href,
      ],
      {
        env: {
          ...process.env,
          HERMITBOX_OPERATOR_TOKEN: 'local-only-doctor-test-token',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(out).toContain('2 open reconciliation issues')
    expect(out).toContain('edge route feed is behind')
    expect({ code, err }).toEqual({ code: 1, err: '' })
    expect(auth).toEqual([null])
  } finally {
    server.stop(true)
  }
})
