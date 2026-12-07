// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `hermitbox sandbox screenshot`: its arguments, and a sandbox made for it deleted after. */
import { expect, test } from 'bun:test'
import type { Hermitbox } from 'hermitbox'
import { screenshot, screenshotArgs } from '../src/sandbox-screenshot.ts'

test('an address alone, or an ID before it, with an optional engine', () => {
  expect(screenshotArgs(['https://example.com'])).toEqual({
    id: undefined,
    url: 'https://example.com',
    engine: undefined,
  })
  expect(
    screenshotArgs(['sb_1', 'http://example.com/a', '--engine', 'kitesurf']),
  ).toEqual({ id: 'sb_1', url: 'http://example.com/a', engine: 'kitesurf' })
  expect(() => screenshotArgs([])).toThrow('Usage:')
  expect(() => screenshotArgs(['example.com'])).toThrow('not an http')
  expect(() => screenshotArgs(['https://a.b', '--engine', 'netscape'])).toThrow(
    '--engine is one of',
  )
})

/** A sandbox that renders one fixed PNG and records what happened to it. */
function fake(asked: string[], templates: string[] = []) {
  const box = {
    browser: {
      screenshot: async (url: string) => {
        asked.push(`screenshot ${url}`)
        return new Uint8Array([0x89, 0x50, 0x4e, 0x47])
      },
    },
    delete: async () => {
      asked.push('delete')
    },
  }
  return {
    templates: async () => templates.map((name) => ({ name })),
    sandbox: async (options: unknown) => {
      asked.push(`sandbox ${JSON.stringify(options)}`)
      return box
    },
  } as unknown as Hermitbox
}

/** A stdout that keeps what it is given, and isn't a terminal. */
function sink(chunks: Uint8Array[], isTTY = false) {
  return {
    isTTY,
    write: (chunk: Uint8Array, done: (error?: Error) => void) => {
      chunks.push(chunk)
      done()
      return true
    },
  } as unknown as NodeJS.WriteStream
}

test('without an ID it makes a sandbox, writes the PNG and deletes the sandbox', async () => {
  const asked: string[] = []
  const chunks: Uint8Array[] = []
  await screenshot(fake(asked), ['https://example.com'], sink(chunks))
  expect(asked).toEqual([
    'sandbox {}',
    'screenshot https://example.com',
    'delete',
  ])
  expect(chunks[0]).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
})

test('without an ID it uses the host browser template when there is one', async () => {
  const asked: string[] = []
  await screenshot(
    fake(asked, ['browser', 'browser-kitesurf']),
    ['https://example.com'],
    sink([]),
  )
  expect(asked[0]).toBe('sandbox {"template":"browser"}')
  const kite: string[] = []
  await screenshot(
    fake(kite, ['browser', 'browser-kitesurf']),
    ['https://example.com', '--engine', 'kitesurf'],
    sink([]),
  )
  expect(kite[0]).toBe('sandbox {"template":"browser-kitesurf"}')
})

test('with an ID it uses that sandbox and keeps it', async () => {
  const asked: string[] = []
  await screenshot(fake(asked), ['sb_1', 'https://example.com'], sink([]))
  expect(asked).toEqual(['sandbox "sb_1"', 'screenshot https://example.com'])
})

test('a terminal is refused before anything is made', async () => {
  const asked: string[] = []
  await expect(
    screenshot(fake(asked), ['https://example.com'], sink([], true)),
  ).rejects.toThrow('Redirect the PNG to a file')
  expect(asked).toEqual([])
})
