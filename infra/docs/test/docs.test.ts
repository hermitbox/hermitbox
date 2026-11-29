// SPDX-License-Identifier: AGPL-3.0-only
/** The documentation Worker's routing, against a stubbed static-assets binding. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import worker, { CURRENT, movedTo, PRODUCTION_HOST } from '../src/index.ts'
import { MOVED } from '../src/moved.ts'

const files: Record<string, string> = {
  [`${CURRENT}`]: '<h1>docs</h1>',
  [`${CURRENT}llms.txt`]: '# Hermitbox',
  [`${CURRENT}tiers.md`]: '# Tiers',
  [`${CURRENT}404`]: '<h1>missing</h1>',
}
const env = {
  ASSETS: {
    fetch: async (request: Request) => {
      const path = new URL(request.url).pathname
      return path in files ? new Response(files[path]) : new Response('', { status: StatusCodes.NOT_FOUND })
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
  expect(answer.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
})
test('a missing versioned page answers 404 with the 404 page', async () => {
  const answer = await get(`${CURRENT}nothing/`)
  expect(answer.status).toBe(StatusCodes.NOT_FOUND)
  expect(await answer.text()).toBe('<h1>missing</h1>')
})
test('only the production host may be indexed', async () => {
  expect((await get(CURRENT)).headers.get('x-robots-tag')).toBe('noindex, nofollow')
  expect((await get(CURRENT, PRODUCTION_HOST)).headers.get('x-robots-tag')).toBeNull()
})
test("a moved page's old address goes to its new one, on the current version only", async () => {
  for (const [path, location] of [
    [`${CURRENT}tiers/`, `${CURRENT}reference/tiers/`],
    [`${CURRENT}connect/mcp/claude.md`, `${CURRENT}integrations/claude.md`],
    [`${CURRENT}host/railway/`, `${CURRENT}hosting/railway/`],
    [`${CURRENT}install/?x=1`, `${CURRENT}get-started/install/?x=1`],
  ]) {
    const answer = await get(path)
    expect(answer.status).toBe(StatusCodes.MOVED_PERMANENTLY)
    expect(answer.headers.get('location')).toBe(location)
  }
  expect(movedTo('/v0.1.0/tiers/')).toBeUndefined()
  expect(movedTo(`${CURRENT}nothing/`)).toBeUndefined()
  expect((await get(`${CURRENT}tiers.md`)).status).toBe(StatusCodes.OK)
})
test('every moved page points at a page that is not itself moved', () => {
  for (const target of Object.values(MOVED)) expect(MOVED[target]).toBeUndefined()
})
