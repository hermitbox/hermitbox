// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installVmDescriptor } from '../src/up-assets.ts'

test('install and remove the managed VM descriptor as the verified release changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-vm-descriptor-test-'))
  try {
    const staged = join(dir, 'vm-bundle.json')
    const installed = join(dir, 'installed.json')
    writeFileSync(staged, 'first release descriptor')
    expect(installVmDescriptor(dir, installed)).toBe(true)
    expect(readFileSync(installed, 'utf8')).toBe('first release descriptor')
    expect(installVmDescriptor(dir, installed)).toBe(false)
    unlinkSync(staged)
    expect(installVmDescriptor(dir, installed)).toBe(true)
    expect(existsSync(installed)).toBe(false)
    expect(installVmDescriptor(dir, installed)).toBe(false)

    const custom = join(dir, 'custom.json')
    writeFileSync(custom, 'operator descriptor')
    symlinkSync(custom, installed)
    expect(() => installVmDescriptor(dir, installed)).toThrow('regular file')
    expect(readFileSync(installed, 'utf8')).toBe('operator descriptor')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
