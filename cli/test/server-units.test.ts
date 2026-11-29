// SPDX-License-Identifier: AGPL-3.0-only
/** hermitboxd's own units on the server preset (cli/src/up-units.ts, `nodeUnits`): written by the
 * installed hermitboxd, and whether that changed them, so a rerun of up restarts hermitboxd under them. */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeUnits } from '../src/up-units.ts'

// Stands in for the installed hermitboxd: records its arguments and prints what `$WRITTEN` holds, as
// `hermitboxd install-units` prints the paths it wrote.
function standIn(dir: string, written: string, exit = 0) {
  const hermitboxd = join(dir, 'hermitboxd')
  writeFileSync(
    hermitboxd,
    `#!/bin/sh\necho "$@" > ${join(dir, 'args')}\nprintf '%s' '${written}'\nexit ${exit}\n`,
    { mode: 0o755 },
  )
  return hermitboxd
}

test('up restarts hermitboxd only when the installed hermitboxd rewrote one of its units', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-units-test-'))
  try {
    expect(
      nodeUnits(
        standIn(dir, '/etc/systemd/system/hermitboxd.service\n'),
        '/srv/root',
      ),
    ).toBe(true)
    expect(readFileSync(join(dir, 'args'), 'utf8').trim()).toBe(
      'install-units --root /srv/root',
    )
    expect(nodeUnits(standIn(dir, ''))).toBe(false)
    expect(readFileSync(join(dir, 'args'), 'utf8').trim()).toBe('install-units')
    expect(() => nodeUnits(standIn(dir, '', 1))).toThrow(
      'hermitboxd could not write its units',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
