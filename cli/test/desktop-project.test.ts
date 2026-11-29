// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('the desktop project warms native controls and opens an editable desktop note', () => {
  const plan = builtinTemplate('desktop')
  expect(plan?.from).toMatch(/@sha256:[a-f0-9]{64}$/)
  expect(plan?.env?.HERMITBOX_TOOL_TEMPLATE).toBe('desktop')
  expect(plan?.files?.['notes.txt']).toContain('Welcome to hermitbox')
  expect(plan?.files?.['AGENTS.md']).toContain('desktop')
  expect(plan?.preview?.port).toBe(8000)
  expect(plan?.files?.['bootstrap.sh']).toContain(
    'python/licenses python/PYTHON.json',
  )
  expect(plan?.user).toBe('1000:1000')
  expect(plan?.units).toBeUndefined()
  expect(plan?.sparePorts).toBe(3)
})

test('an operator-provided desktop image keeps the native desktop startup contract', () => {
  const custom = builtinTemplate('desktop', 'alpine:hermitbox-desktop')
  expect(custom?.from).toBe('alpine:hermitbox-desktop')
  expect(custom?.start).toBe('exec python3 /opt/hermitbox/desktop/start.py')
})
