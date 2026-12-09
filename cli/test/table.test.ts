// SPDX-License-Identifier: AGPL-3.0-only
/** Lists read as tables at a terminal; anything that is not a list of records is left alone. */
import { expect, test } from 'bun:test'
import { tableLines } from '../src/table.ts'

const style = { live: true, color: 'none' as const, width: 100 }

test('a list of records is a table of the fields a person scans first', () => {
  const lines = tableLines(
    [
      {
        guarantees: { 'own-kernel': false },
        id: 'a1',
        state: 'running',
        isolation: 'process',
        project: 'default',
        createdAt: '2026-12-05 11:26:59.365949+00',
        expiresAt: null,
      },
    ],
    style,
    'sandboxes',
  ) as string[]
  expect(lines[0]).toBe(
    '  ID  STATE    ISOLATION  PROJECT  CREATEDAT         EXPIRESAT',
  )
  expect(lines[1]).toBe(
    '  a1  running  process    default  2026-12-05 11:26  –',
  )
  expect(lines.at(-1)).toContain('sandboxes: 1')
  expect(lines.join('\n')).not.toContain('guarantees')
})

test('a wrapped empty list says so, and other results stay JSON', () => {
  expect(tableLines({ templates: [] }, style)).toEqual(['  No templates'])
  expect(tableLines({ id: 'a1', state: 'running' }, style)).toBeUndefined()
  expect(tableLines('text', style)).toBeUndefined()
  expect(tableLines([1, 2], style)).toBeUndefined()
})

test('columns that do not fit the terminal go from the last', () => {
  const lines = tableLines(
    [{ id: 'x'.repeat(30), state: 'sleeping', project: 'p'.repeat(30) }],
    { ...style, width: 50 },
  ) as string[]
  expect(lines[0]).toBe(`  ID${' '.repeat(30)}STATE`)
})

test('control characters in a record print escaped, never as terminal sequences', () => {
  const name = 'demo\u001b[2J\u001b[H\nnext'
  const lines = tableLines([{ id: 'a1', name }], style, 'projects') as string[]
  expect(lines.join('')).not.toContain('\u001b')
  expect(lines[1]).toBe('  a1  demo\\u001b[2J\\u001b[H\\nnext')
})
