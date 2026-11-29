// SPDX-License-Identifier: Apache-2.0
/** The client's URL and key: passed, read from the environment, or read from the file the
 * installer saved. */
import { afterEach, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hermitbox } from '../src/index.ts'

const saved = {
  url: process.env.HERMITBOX_API_URL,
  key: process.env.HERMITBOX_API_KEY,
  config: process.env.HERMITBOX_CONFIG,
}
afterEach(() => {
  for (const [name, value] of [
    ['HERMITBOX_API_URL', saved.url],
    ['HERMITBOX_API_KEY', saved.key],
    ['HERMITBOX_CONFIG', saved.config],
  ] as const)
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
})

test('url and key default to the environment', async () => {
  process.env.HERMITBOX_API_URL = 'https://sandboxes.example.com'
  process.env.HERMITBOX_API_KEY = 'hermitbox_from_environment'
  const seen: Array<{ url: string; auth: string | null }> = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({
      url: String(input),
      auth: new Headers(init?.headers).get('authorization'),
    })
    return Response.json({ sandboxes: [] })
  }) as typeof globalThis.fetch
  await new Hermitbox({ fetch }).sandboxes().catch(() => undefined)
  expect(seen[0]?.url.startsWith('https://sandboxes.example.com/')).toBe(true)
  expect(seen[0]?.auth).toBe('Bearer hermitbox_from_environment')
})

test('passed values win over the environment', () => {
  process.env.HERMITBOX_API_URL = 'https://ignored.example.com'
  process.env.HERMITBOX_API_KEY = 'hermitbox_ignored'
  expect(
    () =>
      new Hermitbox({
        url: 'https://passed.example.com',
        key: 'hermitbox_passed',
      }),
  ).not.toThrow()
})

test('without either it says what to set', () => {
  delete process.env.HERMITBOX_API_URL
  delete process.env.HERMITBOX_API_KEY
  process.env.HERMITBOX_CONFIG = join(tmpdir(), 'hermitbox-absent.json')
  expect(() => new Hermitbox()).toThrow(
    'Install Hermitbox, set HERMITBOX_API_URL and HERMITBOX_API_KEY, or pass url and key',
  )
})

function savedFile(contents: object, mode = 0o600) {
  const directory = mkdtempSync(join(tmpdir(), 'hermitbox-saved-'))
  const path = join(directory, 'client.json')
  writeFileSync(path, JSON.stringify(contents))
  chmodSync(path, mode)
  process.env.HERMITBOX_CONFIG = path
  return directory
}
test('without the environment it reads what the installer saved', async () => {
  delete process.env.HERMITBOX_API_URL
  delete process.env.HERMITBOX_API_KEY
  const directory = savedFile({
    url: 'http://127.0.0.1:8082',
    key: 'hermitbox_saved',
  })
  try {
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      Response.json({
        url: String(input),
        auth: new Headers(init?.headers).get('authorization'),
      })) as typeof globalThis.fetch
    const client = new Hermitbox({ fetch })
    const answer = (await client.project()) as unknown as {
      url: string
      auth: string
    }
    expect(answer.url.startsWith('http://127.0.0.1:8082/')).toBe(true)
    expect(answer.auth).toBe('Bearer hermitbox_saved')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a saved key never goes to another URL', () => {
  process.env.HERMITBOX_API_URL = 'https://elsewhere.example.com'
  delete process.env.HERMITBOX_API_KEY
  const directory = savedFile({
    url: 'http://127.0.0.1:8082',
    key: 'hermitbox_saved',
  })
  try {
    expect(() => new Hermitbox()).toThrow('set HERMITBOX_API_URL')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a saved file others can read is refused', () => {
  delete process.env.HERMITBOX_API_URL
  delete process.env.HERMITBOX_API_KEY
  const directory = savedFile(
    { url: 'http://127.0.0.1:8082', key: 'hermitbox_saved' },
    0o644,
  )
  try {
    expect(() => new Hermitbox()).toThrow('owner-only')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
