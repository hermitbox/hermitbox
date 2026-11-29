// SPDX-License-Identifier: AGPL-3.0-only
/** A reply from an existing localhost service cannot make the new application's cache ready. */
import { expect, test } from 'bun:test'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function installCacheSupervisor(root: string) {
  for (const [source, name] of [
    ['start-redis.cjs', 'start.cjs'],
    ['application.cjs', 'application.cjs'],
  ]) {
    await copyFile(
      new URL(`../../templates/stacks/services/${source}`, import.meta.url),
      join(root, name),
    )
  }
  await writeFile(
    join(root, 'service-user.cjs'),
    'exports.serviceUser=()=>({})',
  )
}

test('another Redis answering during cache startup leaves the application stopped', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hermitbox-cache-ready-'))
  try {
    const bin = join(root, 'redis/usr/bin')
    await mkdir(bin, { recursive: true })
    await installCacheSupervisor(root)
    await writeFile(
      join(bin, 'redis-server'),
      '#!/bin/sh\nsleep 0.3\nexit 1\n',
      { mode: 0o755 },
    )
    await writeFile(
      join(bin, 'redis-cli'),
      '#!/bin/sh\ncase "$*" in *PING*) echo PONG;; *) echo "process_id:1";; esac\n',
      { mode: 0o755 },
    )
    const app = join(root, 'app-started')
    const runner = Bun.spawn(
      [
        'node',
        join(root, 'start.cjs'),
        'sh',
        '-c',
        'touch "$1"; sleep 0.4',
        'app',
        app,
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    )
    expect(await runner.exited).not.toBe(0)
    expect(await Bun.file(app).exists()).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the cache remains available while its application handles termination', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hermitbox-cache-stop-'))
  try {
    const bin = join(root, 'redis/usr/bin')
    await mkdir(bin, { recursive: true })
    await installCacheSupervisor(root)
    await writeFile(
      join(bin, 'redis-server'),
      [
        '#!/usr/bin/env node',
        "const fs = require('node:fs')",
        "fs.writeFileSync('redis.pid', String(process.pid))",
        "process.on('SIGTERM', () => { fs.unlinkSync('redis.pid'); process.exit(0) })",
        'setInterval(() => {}, 1000)',
      ].join('\n'),
      { mode: 0o755 },
    )
    await writeFile(
      join(bin, 'redis-cli'),
      '#!/bin/sh\ntest -f redis.pid && printf "process_id:%s\\n" "$(cat redis.pid)"\n',
      { mode: 0o755 },
    )
    await writeFile(
      join(root, 'app.cjs'),
      [
        "const fs = require('node:fs')",
        "process.on('SIGTERM', () => setTimeout(() => process.exit(fs.existsSync('redis.pid') ? 0 : 7), 200))",
        "console.log('app ready')",
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
    const runner = Bun.spawn(['node', 'start.cjs', 'node', 'app.cjs'], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const output = runner.stdout.getReader()
    try {
      expect(new TextDecoder().decode((await output.read()).value)).toContain(
        'app ready',
      )
      runner.kill('SIGTERM')
      expect(await runner.exited).toBe(0)
      expect(await Bun.file(join(root, 'redis.pid')).exists()).toBe(false)
    } finally {
      runner.kill()
      output.releaseLock()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
