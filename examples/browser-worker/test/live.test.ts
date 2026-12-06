// SPDX-License-Identifier: Apache-2.0
/** The Worker under `wrangler dev`, with Kitesurf rendering real pages. Runs when
 * BROWSER_WORKER_URL names the dev server and BROWSER_SECRET its secret, with the dev server's
 * PAGE_TIMEOUT_MS under 10 s (README.md); skipped otherwise, since it needs the fetched build and
 * the network. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'

const origin = process.env.BROWSER_WORKER_URL
const secret = process.env.BROWSER_SECRET
const live = origin && secret ? test : test.skip
const ask = (body: unknown, token = secret) =>
  fetch(`${origin}/`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
const PAGE = 'https://example.com/'

live('a real page answers its text', async () => {
  const response = await ask({ url: PAGE })
  expect(response.status).toBe(StatusCodes.OK)
  const page = (await response.json()) as { title: string; text: string }
  expect(page.title).toBe('Example Domain')
  expect(page.text).toContain('documentation examples')
})

live('a real page answers a PNG', async () => {
  const response = await ask({ url: PAGE, screenshot: true })
  expect(response.status).toBe(StatusCodes.OK)
  expect(response.headers.get('content-type')).toBe('image/png')
  const png = new Uint8Array(await response.arrayBuffer())
  expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
  expect(png.length).toBeGreaterThan(1000)
})

live(
  'private addresses, a wrong secret and the engine itself are refused',
  async () => {
    for (const url of [
      'http://127.0.0.1:8080/',
      'http://169.254.169.254/',
      'http://localhost/',
    ]) {
      const response = await ask({ url })
      expect(response.status).toBe(StatusCodes.UNPROCESSABLE_ENTITY)
    }
    expect((await ask({ url: PAGE }, 'wrong')).status).toBe(
      StatusCodes.UNAUTHORIZED,
    )
    for (const path of ['/json/version', '/devtools/browser', '/fonts/OFL.txt'])
      expect((await fetch(`${origin}${path}`)).status).toBe(
        StatusCodes.NOT_FOUND,
      )
  },
)

live('a body that is not an object is refused, not thrown on', async () => {
  expect((await ask(null)).status).toBe(StatusCodes.BAD_REQUEST)
})

live(
  'a page past its deadline answers 504, and the next page still loads',
  async () => {
    // httpbin answers this one after 10 s, its longest; README.md runs the dev server with a
    // PAGE_TIMEOUT_MS shorter than that.
    const response = await ask({ url: 'https://httpbin.org/delay/10' })
    expect(response.status).toBe(StatusCodes.GATEWAY_TIMEOUT)
    expect((await ask({ url: PAGE })).status).toBe(StatusCodes.OK)
  },
  { timeout: 60_000 },
)
