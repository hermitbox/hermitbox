// SPDX-License-Identifier: AGPL-3.0-only
/** The installer Worker's routing, against a stubbed release host. */
import { afterEach, expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import worker, { absent, REPOSITORY } from '../src/index.ts'

const realFetch = globalThis.fetch
const asked: string[] = []
const caching: unknown[] = []
function releases(assets: Record<string, string>) {
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit & { cf?: unknown },
  ) => {
    const url = String(input)
    asked.push(url)
    caching.push(init?.cf)
    return url in assets
      ? new Response(assets[url])
      : new Response('Not Found', { status: StatusCodes.NOT_FOUND })
  }) as typeof fetch
}
afterEach(() => {
  globalThis.fetch = realFetch
  asked.length = 0
  caching.length = 0
})
const curl = (path: string, method = 'GET') =>
  worker.fetch(
    new Request(`https://hbx.sh${path}`, {
      method,
      headers: { 'user-agent': 'curl/8.5.0', accept: '*/*' },
    }),
  )

test('the newest release installer is passed through unchanged', async () => {
  releases({
    [`${REPOSITORY}/releases/latest/download/install.sh`]:
      '#!/bin/sh\necho real\n',
  })
  for (const path of ['/', '/install.sh']) {
    const answer = await curl(path)
    expect(answer.status).toBe(StatusCodes.OK)
    expect(answer.headers.get('content-type')).toStartWith('text/x-shellscript')
    expect(await answer.text()).toBe('#!/bin/sh\necho real\n')
  }
})

test('a pinned version reads its own release', async () => {
  releases({
    [`${REPOSITORY}/releases/download/v0.2.0/install.sh`]:
      '#!/bin/sh\necho pinned\n',
  })
  expect(await (await curl('/v0.2.0')).text()).toBe('#!/bin/sh\necho pinned\n')
  expect(await (await curl('/v0.2.0/install.sh')).text()).toBe(
    '#!/bin/sh\necho pinned\n',
  )
})

test('only a found script is cached for long; a missing one for a minute, an error never', async () => {
  releases({})
  await curl('/v0.2.0')
  expect(caching[0]).toEqual({
    cacheEverything: true,
    cacheTtlByStatus: {
      '200-299': 365 * 24 * 60 * 60,
      '404': 60,
      '400-599': 0,
    },
  })
})

test('with no release the script says so and fails', async () => {
  releases({})
  const answer = await curl('/')
  expect(answer.status).toBe(StatusCodes.OK)
  expect(await answer.text()).toBe(absent('there is no release yet'))
  expect(await (await curl('/v9.9.9')).text()).toBe(
    absent('there is no release v9.9.9'),
  )
  const ran = Bun.spawnSync(['sh', '-c', absent('there is no release yet')])
  expect(ran.exitCode).toBe(1)
  expect(ran.stderr.toString()).toContain(REPOSITORY)
})

test('a release host error still answers a script that fails', async () => {
  globalThis.fetch = (async () =>
    new Response('busy', {
      status: StatusCodes.SERVICE_UNAVAILABLE,
    })) as unknown as typeof fetch
  const answer = await curl('/')
  expect(answer.status).toBe(StatusCodes.OK)
  expect(answer.headers.get('cache-control')).toBe('no-store')
  expect(await answer.text()).toBe(
    absent('the release host answered an error; try again'),
  )
})

test('a release host that never answers still answers a script that fails', async () => {
  globalThis.fetch = (async () => {
    throw new TypeError('connection reset')
  }) as unknown as typeof fetch
  const answer = await curl('/')
  expect(answer.status).toBe(StatusCodes.OK)
  expect(answer.headers.get('cache-control')).toBe('no-store')
  expect(await answer.text()).toBe(
    absent('the release host answered an error; try again'),
  )
})

test('a browser is sent to the project, and other paths too', async () => {
  releases({})
  const page = await worker.fetch(
    new Request('https://hbx.sh/', {
      headers: { 'user-agent': 'Mozilla/5.0', accept: 'text/html,*/*' },
    }),
  )
  expect(page.status).toBe(StatusCodes.MOVED_TEMPORARILY)
  expect(page.headers.get('location')).toBe(REPOSITORY)
  expect((await curl('/docs')).headers.get('location')).toBe(REPOSITORY)
  expect(asked).toEqual([])
})

test('only GET and HEAD are answered', async () => {
  releases({ [`${REPOSITORY}/releases/latest/download/install.sh`]: 'x' })
  expect((await curl('/', 'POST')).status).toBe(StatusCodes.METHOD_NOT_ALLOWED)
  const head = await curl('/', 'HEAD')
  expect(head.status).toBe(StatusCodes.OK)
  expect(await head.text()).toBe('')
})

test('nightly resolves the highest nightly tag from releases.atom without moving default', async () => {
  const atom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry><link rel="alternate" href="${REPOSITORY}/releases/tag/v0.3.5" /></entry>
  <entry><link rel="alternate" href="${REPOSITORY}/releases/tag/v0.3.5-nightly.20261208.1" /></entry>
  <entry><link rel="alternate" href="${REPOSITORY}/releases/tag/v0.3.5-nightly.20261208.10" /></entry>
  <entry><link rel="alternate" href="${REPOSITORY}/releases/tag/v0.3.5-nightly.20261208.2" /></entry>
</feed>`
  releases({
    [`${REPOSITORY}/releases.atom`]: atom,
    [`${REPOSITORY}/releases/latest/download/install.sh`]:
      '#!/bin/sh\necho stable\n',
    [`${REPOSITORY}/releases/download/v0.3.5-nightly.20261208.10/install.sh`]:
      '#!/bin/sh\necho nightly-10\n',
  })

  for (const path of ['/nightly', '/nightly/install.sh']) {
    const answer = await curl(path)
    expect(answer.status).toBe(StatusCodes.OK)
    expect(answer.headers.get('content-type')).toStartWith('text/x-shellscript')
    expect(await answer.text()).toBe('#!/bin/sh\necho nightly-10\n')
  }

  const head = await curl('/nightly', 'HEAD')
  expect(head.status).toBe(StatusCodes.OK)
  expect(await head.text()).toBe('')

  const stable = await curl('/')
  expect(await stable.text()).toBe('#!/bin/sh\necho stable\n')

  const browser = await worker.fetch(
    new Request('https://hbx.sh/nightly', {
      headers: { 'user-agent': 'Mozilla/5.0', accept: 'text/html,*/*' },
    }),
  )
  expect(browser.status).toBe(StatusCodes.MOVED_TEMPORARILY)
  expect(browser.headers.get('location')).toBe(REPOSITORY)
})

test('nightly fails with a shell message when no nightly exists or upstream errors', async () => {
  releases({
    [`${REPOSITORY}/releases.atom`]: `<feed><entry><link href="${REPOSITORY}/releases/tag/v0.3.4"/></entry></feed>`,
  })
  const missing = await curl('/nightly')
  expect(missing.status).toBe(StatusCodes.OK)
  expect(await missing.text()).toBe(absent('there is no nightly release yet'))

  globalThis.fetch = (async () =>
    new Response('busy', {
      status: StatusCodes.BAD_GATEWAY,
    })) as unknown as typeof fetch
  const error = await curl('/nightly')
  expect(error.headers.get('cache-control')).toBe('no-store')
  expect(await error.text()).toBe(
    absent('the release host answered an error; try again'),
  )
})
