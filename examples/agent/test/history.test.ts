/** Tests of the kept conversation: whole turns from the newest, within a byte budget. */
import { expect, test } from 'bun:test'
import type { ModelMessage } from 'ai'
import { trimmed } from '../src/history.ts'

const user = (text: string): ModelMessage => ({ role: 'user', content: text })
const reply = (text: string): ModelMessage => ({
  role: 'assistant',
  content: text,
})
const size = (m: ModelMessage[]) =>
  m.reduce((n, x) => n + new TextEncoder().encode(JSON.stringify(x)).length, 0)

test('keeps everything within the budget', () => {
  const all = [user('a'), reply('b'), user('c'), reply('d')]
  expect(trimmed(all, 10_000)).toEqual(all)
})

test('drops the oldest whole turns and starts at a user message', () => {
  const all = [user('a'.repeat(500)), reply('b'), user('c'), reply('d')]
  const kept = trimmed(all, size(all.slice(1)))
  expect(kept).toEqual([user('c'), reply('d')])
})

test('drops a turn larger than the budget', () => {
  expect(trimmed([user('x'.repeat(100))], 10)).toEqual([])
})
