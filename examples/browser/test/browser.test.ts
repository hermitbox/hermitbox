/** Tests of the browser demo's gate, its kept pages and how it reads an address. */
import { expect, mock, test } from 'bun:test'
import { DAY_MS, HOUR_MS } from '../../../control/src/durations.ts'
import { address } from '../src/address.ts'
import { limits } from '../src/limits.ts'
import {
  createPageTables,
  keepVisit,
  loadedSince,
  shot,
  visits,
} from '../src/pages.ts'
import { memorySql } from './sql.ts'

class Base {
  ctx: unknown
  env: unknown
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx
    this.env = env
  }
}
// Every export the other workspaces' tests import, since one bun test
// process shares this mock with them.
mock.module('cloudflare:workers', () => ({
  DurableObject: Base,
  WorkerEntrypoint: Base,
}))
const { Gate } = await import('../src/gate.ts')

function gate(vars: Record<string, string> = {}) {
  return new Gate({ storage: { sql: memorySql() } } as never, vars)
}

test('the demo refuses past its browsers alive at once, and per address', async () => {
  const g = gate({ BROWSER_LIVE_BROWSERS: '2', BROWSER_ADDRESS_BROWSERS: '1' })
  expect((await g.admit('a', '1.1.1.1', 0)).ok).toBe(true)
  expect(await g.admit('b', '1.1.1.1', 0)).toEqual({
    ok: false,
    reason: expect.stringContaining('This address holds as many browsers'),
  })
  expect((await g.admit('b', '2.2.2.2', 0)).ok).toBe(true)
  expect(await g.admit('c', '3.3.3.3', 0)).toEqual({
    ok: false,
    reason: expect.stringContaining('Every browser the demo keeps is taken'),
  })
  g.gone('a')
  expect((await g.admit('c', '3.3.3.3', 0)).ok).toBe(true)
})

test('a browser counts until its own maximum age', async () => {
  const g = gate({ BROWSER_LIVE_BROWSERS: '1', BROWSER_MAX_AGE_DAYS: '3' })
  expect(await g.admit('a', '1.1.1.1', 0)).toEqual({
    ok: true,
    maxAt: 3 * DAY_MS,
  })
  expect((await g.admit('b', '2.2.2.2', 3 * DAY_MS - 1)).ok).toBe(false)
  expect((await g.admit('b', '2.2.2.2', 3 * DAY_MS)).ok).toBe(true)
})

test('the day budget refuses with "come back tomorrow", and the next UTC day has it again', () => {
  const g = gate({ BROWSER_PAGES_PER_DAY: '2' })
  const noon = 10 * DAY_MS + 12 * HOUR_MS
  expect(g.page(noon).ok).toBe(true)
  expect(g.page(noon + 1).ok).toBe(true)
  expect(g.pagesLeft(noon + 2)).toBe(0)
  expect(g.page(noon + 2)).toEqual({
    ok: false,
    reason: expect.stringContaining('Come back tomorrow'),
  })
  expect(g.page(11 * DAY_MS).ok).toBe(true)
  expect(g.pagesLeft(11 * DAY_MS)).toBe(1)
})

test('a screenshot is kept in parts and read back whole', () => {
  const sql = memorySql()
  createPageTables(sql)
  const png = new Uint8Array(limits.partBytes * 2 + 7).map((_, i) => i % 251)
  const kept = keepVisit(
    sql,
    { url: 'https://example.com/', at: 1, ms: 900, error: null },
    png,
  )
  expect(kept.bytes).toBe(png.byteLength)
  expect(shot(sql, kept.i)).toEqual(png)
})

test('the oldest pages go past the pages kept, and the hourly count keeps them', () => {
  const sql = memorySql()
  createPageTables(sql)
  for (let at = 0; at < limits.pagesKept + 3; at++)
    keepVisit(
      sql,
      { url: `https://example.com/${at}`, at, ms: 1, error: null },
      new Uint8Array([at]),
    )
  const kept = visits(sql)
  expect(kept.length).toBe(limits.pagesKept)
  expect(kept[0].url).toBe(`https://example.com/${limits.pagesKept + 2}`)
  expect(shot(sql, 1)).toBeNull()
  expect(loadedSince(sql, 0)).toBe(limits.pagesKept + 3)
})

test('an address is read as an address bar reads it', () => {
  expect(address('example.com')?.href).toBe('https://example.com/')
  expect(address(' http://example.com/a ')?.href).toBe('http://example.com/a')
  expect(address('example.com:8080/a')?.href).toBe('https://example.com:8080/a')
  expect(address('ftp://example.com')).toBeNull()
  expect(address('https://user:secret@example.com/')).toBeNull()
  expect(address('user@example.com')).toBeNull()
  expect(address('javascript:alert(1)')).toBeNull()
  expect(address('')).toBeNull()
  expect(address(`https://e.com/${'a'.repeat(limits.urlChars)}`)).toBeNull()
})
