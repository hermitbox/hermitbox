// SPDX-License-Identifier: AGPL-3.0-only
/** The documentation Worker's routing, against a stubbed static-assets binding. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import worker, {
  CURRENT,
  KEEP,
  LATEST,
  PRODUCTION_HOST,
  REVALIDATE,
} from '../src/index.ts'

const files: Record<string, string> = {
  [`${CURRENT}`]: '<h1>docs</h1>',
  [`${CURRENT}llms.txt`]: '# Hermitbox',
  [`${CURRENT}tiers.md`]: '# Tiers',
  [`${CURRENT}404`]: '<h1>missing</h1>',
  [`${CURRENT}_astro/page.Ab12Cd34.js`]: 'export {}',
  [`${CURRENT}design-system/tokens.css`]: ':root {}',
  [`${CURRENT}design-system/fonts/DepartureMono-Regular.woff2`]: 'font',
}
const env = {
  ASSETS: {
    fetch: async (request: Request) => {
      const path = new URL(request.url).pathname
      return path in files
        ? new Response(files[path])
        : new Response('', { status: StatusCodes.NOT_FOUND })
    },
  },
}
const get = (path: string, host = 'hermitbox-docs.example.workers.dev') =>
  worker.fetch(new Request(`https://${host}${path}`), env)

test('an address without a version goes to the current version', async () => {
  for (const [path, location] of [
    ['/', CURRENT],
    ['/agents/', `${CURRENT}agents/`],
    ['/connect/mcp/?x=1', `${CURRENT}connect/mcp/?x=1`],
  ]) {
    const answer = await get(path)
    expect(answer.status).toBe(StatusCodes.MOVED_TEMPORARILY)
    expect(answer.headers.get('location')).toBe(location)
  }
})
test('latest goes to the same page of the newest release', async () => {
  for (const [path, location] of [
    [LATEST, CURRENT],
    [`${LATEST}/`, CURRENT],
    [
      `${LATEST}/get-started/install/?x=1`,
      `${CURRENT}get-started/install/?x=1`,
    ],
  ]) {
    const answer = await get(path)
    expect(answer.status).toBe(StatusCodes.MOVED_TEMPORARILY)
    expect(answer.headers.get('location')).toBe(location)
  }
  // A page whose name only starts with "latest" is a page of the newest release, not the alias.
  expect((await get('/latest-news/')).headers.get('location')).toBe(
    `${CURRENT}latest-news/`,
  )
})
test('an older release is served from its own pages', async () => {
  files['/v0.1.0/'] = '<h1>old docs</h1>'
  const answer = await get('/v0.1.0/')
  expect(answer.status).toBe(StatusCodes.OK)
  expect(await answer.text()).toBe('<h1>old docs</h1>')
})
test("a version's root without its slash goes to that version's index", async () => {
  const answer = await get(CURRENT.slice(0, -1))
  expect(answer.status).toBe(StatusCodes.MOVED_TEMPORARILY)
  expect(answer.headers.get('location')).toBe(CURRENT)
  const older = await get('/v0.1.0?x=1')
  expect(older.headers.get('location')).toBe('/v0.1.0/?x=1')
})
test('llms.txt is served from the current version at the root', async () => {
  const answer = await get('/llms.txt')
  expect(answer.status).toBe(StatusCodes.OK)
  expect(await answer.text()).toBe('# Hermitbox')
  expect(answer.headers.get('content-type')).toBe('text/plain; charset=utf-8')
})
test('a Markdown twin is served as Markdown', async () => {
  const answer = await get(`${CURRENT}tiers.md`)
  expect(answer.headers.get('content-type')).toBe(
    'text/markdown; charset=utf-8',
  )
})
test('a missing versioned page answers 404 with the 404 page', async () => {
  const answer = await get(`${CURRENT}nothing/`)
  expect(answer.status).toBe(StatusCodes.NOT_FOUND)
  expect(await answer.text()).toBe('<h1>missing</h1>')
})
test('only the production host may be indexed', async () => {
  expect((await get(CURRENT)).headers.get('x-robots-tag')).toBe(
    'noindex, nofollow',
  )
  expect(
    (await get(CURRENT, PRODUCTION_HOST)).headers.get('x-robots-tag'),
  ).toBeNull()
})
test('hashed and digest-pinned files are kept; pages are checked again', async () => {
  for (const path of [
    `${CURRENT}_astro/page.Ab12Cd34.js`,
    `${CURRENT}design-system/tokens.css?v=2cb58182698`,
    `${CURRENT}design-system/fonts/DepartureMono-Regular.woff2`,
  ]) {
    const answer = await get(path)
    expect(answer.status).toBe(StatusCodes.OK)
    expect(answer.headers.get('cache-control')).toBe(KEEP)
  }
  for (const path of [CURRENT, `${CURRENT}tiers.md`, '/llms.txt']) {
    const answer = await get(path)
    expect(answer.status).toBe(StatusCodes.OK)
    expect(answer.headers.get('cache-control')).toBe(REVALIDATE)
  }
  const missing = await get(`${CURRENT}_astro/gone.js`)
  expect(missing.status).toBe(StatusCodes.NOT_FOUND)
  expect(missing.headers.get('cache-control')).toBe(REVALIDATE)
})
