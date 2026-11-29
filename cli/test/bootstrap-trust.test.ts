// SPDX-License-Identifier: AGPL-3.0-only
/** Release installer digest checks with inert downloads. Stop at the first unpack or executable-mode change. */
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const template = readFileSync(
  new URL('../../deploy/install.sh', import.meta.url),
  'utf8',
)
const fixtures = [
  {
    machine: 'x86_64',
    preset: 'server',
    filename: 'hermitbox',
    token: '__HERMITBOX_CLI_X64_SHA256__',
  },
  {
    machine: 'x86_64',
    preset: 'user',
    filename: 'hermitbox-bootstrap-linux-x64.tar.gz',
    token: '__HERMITBOX_BOOTSTRAP_X64_SHA256__',
  },
  {
    machine: 'aarch64',
    preset: 'server',
    filename: 'hermitbox-linux-arm64',
    token: '__HERMITBOX_CLI_ARM64_SHA256__',
  },
  {
    machine: 'aarch64',
    preset: 'user',
    filename: 'hermitbox-bootstrap-linux-arm64.tar.gz',
    token: '__HERMITBOX_BOOTSTRAP_ARM64_SHA256__',
  },
]
const original = (filename: string) => `\0release fixture for ${filename}\n`
const digest = (bytes: string) =>
  createHash('sha256').update(bytes).digest('hex')
const installer = fixtures.reduce(
  (script, f) => script.replaceAll(f.token, digest(original(f.filename))),
  template,
)
const reachedTool = 73

for (const { machine, preset, filename } of fixtures) {
  for (const changed of [false, true]) {
    test(`installer ${changed ? 'rejects changed' : 'accepts pinned'} ${filename} with an agreeing mirror manifest`, async () => {
      const directory = mkdtempSync(join(tmpdir(), 'hermitbox-bootstrap-test-'))
      const consumed = join(directory, 'consumed')
      writeFileSync(consumed, '')
      // These trusted test tools stop the installer before any extraction, launch or permanent write.
      for (const tool of ['chmod', 'tar', 'install']) {
        writeFileSync(
          join(directory, tool),
          `#!/bin/sh\nprintf '%s\\n' ${tool} >> "$HERMITBOX_TEST_CONSUMED"\nexit ${reachedTool}\n`,
          { mode: 0o755 },
        )
      }
      writeFileSync(
        join(directory, 'uname'),
        '#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo "$HERMITBOX_TEST_MACHINE";; *) exit 1;; esac\n',
        { mode: 0o755 },
      )
      const bytes = changed
        ? `\0different fixture for ${filename}\n`
        : original(filename)
      const requests: string[] = []
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
          const name = new URL(request.url).pathname.slice(1)
          requests.push(name)
          if (name === 'SHA256SUMS')
            return new Response(`${digest(bytes)}  ${filename}\n`)
          if (name === filename) return new Response(bytes)
          return new Response(null, { status: 404 })
        },
      })
      try {
        const child = Bun.spawn(['sh', '-s'], {
          env: {
            ...process.env,
            PATH: `${directory}:${process.env.PATH}`,
            HOME: directory,
            HERMITBOX_RELEASE_BASE_URL: server.url.origin,
            HERMITBOX_PRESET: preset,
            HERMITBOX_TEST_MACHINE: machine,
            HERMITBOX_TEST_CONSUMED: consumed,
          },
          stdin: new TextEncoder().encode(installer),
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const [exit, , stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        expect(requests).toContain(filename)
        const action = readFileSync(consumed, 'utf8').trim()
        if (changed) {
          expect(action).toBe('')
          expect(exit).not.toBe(0)
          expect(stderr).toMatch(/checksum|digest|sha256/i)
        } else {
          expect(action).toBe(preset === 'server' ? 'chmod' : 'tar')
          expect(exit).toBe(reachedTool)
        }
      } finally {
        server.stop(true)
        rmSync(directory, { recursive: true, force: true })
      }
    })
  }
}
