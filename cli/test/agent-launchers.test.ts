// SPDX-License-Identifier: AGPL-3.0-only
/** Exercise the generated coding agent launchers in a fresh ordinary-user directory. */
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agentLauncher,
  agentRecipe,
  agentTemplate,
} from '../src/coding-agent-catalog.ts'

test.each([
  { name: 'codex', installer: 'npm', expected: ['--no-daemon', 'two words'] },
  { name: 'goose', installer: 'python3', expected: ['two words'] },
])(
  '$name keeps first-run configuration in its attached session',
  async ({ name, installer, expected }) => {
    const dir = await mkdtemp(join(tmpdir(), 'hermitbox-agent-launcher-'))
    try {
      const tools = join(dir, 'tools')
      await mkdir(tools)
      const install = [
        '#!/bin/sh',
        'set -eu',
        `cat > ".hermitbox-coding-agent/bin/${name}" <<'PROGRAM'`,
        '#!/bin/sh',
        'printf "%s\\n" "$@"',
        'PROGRAM',
        `chmod +x ".hermitbox-coding-agent/bin/${name}"`,
      ].join('\n')
      await writeFile(join(tools, installer), install, { mode: 0o700 })
      const env = { PATH: `${tools}:/usr/bin:/bin`, HOME: dir }
      const plan = agentTemplate(agentRecipe(name), 'container')
      const prepare = Bun.spawnSync(['sh', '-ec', plan.run?.join('\n') ?? ''], {
        cwd: dir,
        env,
      })
      expect(prepare.exitCode, prepare.stderr.toString()).toBe(0)
      const launched = Bun.spawnSync([agentLauncher, 'two words'], {
        cwd: dir,
        env,
      })
      expect(launched.exitCode, launched.stderr.toString()).toBe(0)
      expect(launched.stdout.toString().trimEnd().split('\n')).toEqual([
        ...expected,
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)

test('Python agent packages stage their installation on the sandbox data disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hermitbox-agent-pip-'))
  try {
    const tools = join(dir, 'tools')
    await mkdir(tools)
    const install = [
      '#!/bin/sh',
      'set -eu',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell script, whose ${…} the shell expands
      'case "${TMPDIR:-/tmp}" in "$PWD"/.hermitbox-coding-agent/*) ;; *) exit 28 ;; esac',
      'test -d "$TMPDIR" && test -w "$TMPDIR"',
      'mkdir -p .hermitbox-coding-agent/python/bin',
      'touch .hermitbox-coding-agent/python/bin/vibe',
    ].join('\n')
    await writeFile(join(tools, 'python3'), install, { mode: 0o700 })
    const plan = agentTemplate(agentRecipe('vibe'), 'container')
    const result = Bun.spawnSync(
      ['sh', '-ec', [...(plan.run ?? []), plan.ready].join('\n')],
      {
        cwd: dir,
        env: { HOME: dir, PATH: `${tools}:/usr/bin:/bin`, TMPDIR: '/tmp' },
      },
    )
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
