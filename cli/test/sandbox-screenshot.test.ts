// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `hermitbox sandbox screenshot`: its arguments, and a sandbox made for it deleted after. */
import { expect, test } from 'bun:test'
import { type Hermitbox, HermitboxError } from 'hermitbox'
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

/** A host that records what happened. A container host renders only from a browser
 * template and refuses an ordinary sandbox as unsupported, as the agent does; a process host
 * renders in any sandbox. */
function fake(
  asked: string[],
  { templates = [] as string[], container = false, canMake = true } = {},
) {
  const made = [...templates]
  return {
    templates: async () => made.map((name) => ({ name })),
    template: async (options: { name: string }) => {
      asked.push(`template ${options.name}`)
      if (!canMake) throw new Error('no container runtime on this host')
      made.push(options.name)
    },
    sandbox: async (options: unknown) => {
      asked.push(`sandbox ${JSON.stringify(options)}`)
      const fromTemplate =
        typeof options === 'object' && options !== null && 'template' in options
      return {
        browser: {
          screenshot: async (url: string) => {
            if (container && !fromTemplate && typeof options !== 'string')
              throw new HermitboxError(
                501,
                'unsupported',
                'Use the browser template for this tool',
              )
            asked.push(`screenshot ${url}`)
            return new Uint8Array([0x89, 0x50, 0x4e, 0x47])
          },
        },
        delete: async () => {
          asked.push('delete')
        },
      }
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
    fake(asked, { templates: ['browser', 'browser-kitesurf'] }),
    ['https://example.com'],
    sink([]),
  )
  expect(asked[0]).toBe('sandbox {"template":"browser"}')
  const kite: string[] = []
  await screenshot(
    fake(kite, { templates: ['browser', 'browser-kitesurf'] }),
    ['https://example.com', '--engine', 'kitesurf'],
    sink([]),
  )
  expect(kite[0]).toBe('sandbox {"template":"browser-kitesurf"}')
})

test('a container host with no template yet gets one made, then the page', async () => {
  const asked: string[] = []
  const said: string[] = []
  const chunks: Uint8Array[] = []
  await screenshot(
    fake(asked, { container: true }),
    ['https://example.com'],
    sink(chunks),
    (line) => said.push(line),
  )
  expect(asked).toEqual([
    'sandbox {}',
    'delete',
    'template browser',
    'sandbox {"template":"browser"}',
    'screenshot https://example.com',
    'delete',
  ])
  expect(said[0]).toContain('making it now')
  expect(chunks).toHaveLength(1)
})

test('a template that cannot be made is refused, naming both reasons and the way on', async () => {
  const asked: string[] = []
  const action =
    'Start a Docker-compatible engine: rootless Docker or Podman as this user, or Docker as root with the server preset'
  await expect(
    screenshot(
      fake(asked, { container: true, canMake: false }),
      ['https://example.com'],
      sink([]),
      () => {},
      async () => action,
    ),
  ).rejects.toThrow(
    `Use the browser template for this tool. Making the browser template failed too: no container runtime on this host. ${action}`,
  )
})

test('without an action from the host, the refusal points at hermitbox doctor', async () => {
  await expect(
    screenshot(
      fake([], { container: true, canMake: false }),
      ['https://example.com'],
      sink([]),
      () => {},
    ),
  ).rejects.toThrow('Run `hermitbox doctor` on the host')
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
