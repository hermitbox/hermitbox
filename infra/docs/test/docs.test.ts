// SPDX-License-Identifier: AGPL-3.0-only
/** The documentation Worker's routing, against a stubbed static-assets binding. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import worker, {
  CURRENT,
  KEEP,
  LATEST,
  NIGHTLY,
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
  [`${NIGHTLY}/`]: '<h1>nightly docs</h1>',
  [`${NIGHTLY}/get-started/install/`]: '<h1>nightly install</h1>',
  [`${NIGHTLY}/llms.txt`]: '# Hermitbox Nightly',
  [`${NIGHTLY}/_astro/nightly.Ef56Gh78.js`]: 'export {}',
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
const get = (
  path: string,
  host = 'hermitbox-docs.example.workers.dev',
  overrides?: { DEFAULT_VERSION?: string },
) =>
  worker.fetch(new Request(`https://${host}${path}`), { ...env, ...overrides })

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
test('nightly docs are served under /nightly/ with noindex while default and latest stay on stable', async () => {
  const bare = await get(NIGHTLY, PRODUCTION_HOST)
  expect(bare.status).toBe(StatusCodes.MOVED_TEMPORARILY)
  expect(bare.headers.get('location')).toBe(`${NIGHTLY}/`)
  expect(bare.headers.get('x-robots-tag')).toBe('noindex, nofollow')

  const root = await get(`${NIGHTLY}/`, PRODUCTION_HOST)
  expect(root.status).toBe(StatusCodes.OK)
  expect(await root.text()).toBe('<h1>nightly docs</h1>')
  expect(root.headers.get('x-robots-tag')).toBe('noindex, nofollow')
  expect(root.headers.get('cache-control')).toBe(REVALIDATE)

  const subpage = await get(`${NIGHTLY}/get-started/install/`, PRODUCTION_HOST)
  expect(subpage.status).toBe(StatusCodes.OK)
  expect(await subpage.text()).toBe('<h1>nightly install</h1>')
  expect(subpage.headers.get('x-robots-tag')).toBe('noindex, nofollow')

  const llms = await get(`${NIGHTLY}/llms.txt`, PRODUCTION_HOST)
  expect(llms.status).toBe(StatusCodes.OK)
  expect(await llms.text()).toBe('# Hermitbox Nightly')
  expect(llms.headers.get('content-type')).toBe('text/plain; charset=utf-8')
  expect(llms.headers.get('x-robots-tag')).toBe('noindex, nofollow')

  const assetAnswer = await get(
    `${NIGHTLY}/_astro/nightly.Ef56Gh78.js`,
    PRODUCTION_HOST,
  )
  expect(assetAnswer.status).toBe(StatusCodes.OK)
  expect(assetAnswer.headers.get('cache-control')).toBe(KEEP)
  expect(assetAnswer.headers.get('x-robots-tag')).toBe('noindex, nofollow')

  const missing = await get(`${NIGHTLY}/missing/`, PRODUCTION_HOST)
  expect(missing.status).toBe(StatusCodes.NOT_FOUND)
  expect(await missing.text()).toBe('<h1>missing</h1>')
  expect(missing.headers.get('x-robots-tag')).toBe('noindex, nofollow')

  files['/v0.3.4/'] = '<h1>0.3.4</h1>'
  files['/v0.3.4/llms.txt'] = '# 0.3.4'
  const pinnedRoot = await get('/', PRODUCTION_HOST, {
    DEFAULT_VERSION: '0.3.4',
  })
  expect(pinnedRoot.status).toBe(StatusCodes.MOVED_TEMPORARILY)
  expect(pinnedRoot.headers.get('location')).toBe('/v0.3.4/')
  const pinnedLatest = await get(`${LATEST}/agents/`, PRODUCTION_HOST, {
    DEFAULT_VERSION: '0.3.4',
  })
  expect(pinnedLatest.headers.get('location')).toBe('/v0.3.4/agents/')
  const pinnedLlms = await get('/llms.txt', PRODUCTION_HOST, {
    DEFAULT_VERSION: '0.3.4',
  })
  expect(await pinnedLlms.text()).toBe('# 0.3.4')
})
