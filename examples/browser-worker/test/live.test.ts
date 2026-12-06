// SPDX-License-Identifier: Apache-2.0
/** The Worker under `wrangler dev`, with Kitesurf rendering real pages. Runs when
 * BROWSER_WORKER_URL names the dev server and BROWSER_SECRET its secret (README.md); skipped
 * otherwise, since it needs the fetched build and the network. */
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
