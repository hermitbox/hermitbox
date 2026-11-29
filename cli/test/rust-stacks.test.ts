// SPDX-License-Identifier: AGPL-3.0-only
/** Check the locked Rust and Axum starters. A controlled compiler exercises watcher rebuilds and shutdown. */

import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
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
import { until } from '../../control/e2e/waits.ts'
import { SECOND_MS } from '../../control/src/durations.ts'
import { builtinTemplate } from '../src/builtin-template.ts'

for (const name of ['rust', 'axum']) {
  test(`${name} ships a locked native Rust project with a watched preview`, () => {
    const plan = builtinTemplate(name)
    expect(plan?.name).toBe(name)
    if (!plan?.files) throw new Error(`Missing ${name} starter`)
    expect(plan.from).toMatch(/\/rust:\S+@sha256:[a-f0-9]{64}$/)
    expect(plan.files['Cargo.lock']).toContain('version = 4')
    expect(plan.files['src/main.rs']).toContain('Ready to edit')
    expect(plan.files['AGENTS.md']).toContain('cargo test --locked')
    expect(plan.start).toContain('dev.sh')
    expect(plan.preview?.port).toBe(3000)
    if (name === 'axum')
      expect(plan.files['Cargo.lock']).toContain('name = "axum"')
  })
}

// The Linux image provides setsid. A controlled compiler exercises its process lifecycle.
test.skipIf(!Bun.which('setsid'))(
  'the native watcher tracks build.rs and stops an active rebuild and its server',
  async () => {
    const files = builtinTemplate('rust')?.files
    if (!files) throw new Error('Missing Rust starter')
    const dir = mkdtempSync(join(tmpdir(), 'hermitbox-watcher-'))
    const path = (name: string) => join(dir, name)
    const read = (name: string) => readFileSync(path(name), 'utf8').trim()
    const write = (name: string, content: string) =>
      writeFileSync(path(name), content, { mode: 0o755 })
    for (const subdir of ['src', 'scripts', 'target/debug'])
      mkdirSync(path(subdir), { recursive: true })
    for (const name of [
      'dev.sh',
      'scripts/watch-build.sh',
      'src/main.rs',
      'Cargo.toml',
      'Cargo.lock',
    ]) {
      write(name, String(files[name]))
    }
    write(
      'cargo',
      [
        '#!/bin/sh',
        'if [ -f slow ]; then',
        "  trap 'touch compiler.stopped; exit 0' TERM",
        '  echo $$ > compiler.pid',
        '  sh ./child.sh',
        'fi',
        'echo built >> builds',
      ].join('\n'),
    )
    // A separate foreground subprocess keeps the compiler busy until its whole process group stops.
    write(
      'child.sh',
      [
        '#!/bin/sh',
        "trap 'touch child.stopped; exit 0' TERM",
        'echo $$ > child.pid',
        'while :; do sleep 1; done',
      ].join('\n'),
    )
    write(
      'target/debug/server',
      [
        '#!/bin/sh',
        "trap 'touch server-$$.stopped; exit 0' TERM",
        'echo $$ > server.pid',
        'while :; do sleep 0.1; done',
      ].join('\n'),
    )
    const watcher = spawn('sh', ['dev.sh'], {
      cwd: dir,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      stdio: 'ignore',
    })
    const exited = once(watcher, 'exit')
    const started = (n: number) =>
      until(
        `native build ${n}`,
        async () =>
          existsSync(path('builds')) && read('builds').split('\n').length === n,
        3 * SECOND_MS,
      )
    try {
      await started(1)
      write('build.rs', 'fn main() {}')
      await started(2)
      write(
        'build.rs',
        'fn main() { println!("cargo::rerun-if-env-changed=PORT"); }',
      )
      await started(3)
      rmSync(path('build.rs'))
      await started(4)
      write('slow', '')
      write('src/main.rs', '// start a slow build')
      await until(
        'compiler subprocess starts',
        async () => existsSync(path('child.pid')),
        3 * SECOND_MS,
      )
      const server = read('server.pid')
      watcher.kill('SIGTERM')
      for (const marker of [
        'child.stopped',
        'compiler.stopped',
        `server-${server}.stopped`,
      ]) {
        await until(marker, async () => existsSync(path(marker)), 2 * SECOND_MS)
      }
      expect((await exited)[0]).toBe(0)
    } finally {
      watcher.kill('SIGKILL')
      for (const name of ['child', 'compiler', 'server']) {
        if (!existsSync(path(`${name}.pid`))) continue
        const pid = read(`${name}.pid`)
        const stopped =
          name === 'server' ? `server-${pid}.stopped` : `${name}.stopped`
        if (existsSync(path(stopped))) continue
        try {
          process.kill(Number(pid), 'SIGKILL')
        } catch {}
      }
      await exited
      rmSync(dir, { recursive: true, force: true })
    }
  },
  15 * SECOND_MS,
)
