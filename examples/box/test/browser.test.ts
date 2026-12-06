/** Tests of the call to the browser Worker: what it sends, and each kind of answer. */
import { expect, test } from 'bun:test'
import { fetchPage as fetchWith } from '../src/browser.ts'

const fetchPage = (
  env: Parameters<typeof fetchWith>[0],
  url: string,
  shot: boolean,
) => fetchWith(env, url, shot, { timeoutMs: 1000 })

function worker(answer: Response) {
  const seen: { auth: string | null; body: unknown }[] = []
  const BROWSER = {
    fetch: async (_url: string, init: RequestInit) => {
      seen.push({
        auth: new Headers(init.headers).get('authorization'),
        body: JSON.parse(String(init.body)),
      })
      return answer
    },
  } as unknown as Fetcher
  return { env: { BROWSER, BROWSER_SECRET: 's3' }, seen }
}

test('text: sends the bearer and the url, answers title and text', async () => {
  const { env, seen } = worker(
    Response.json({ url: 'u', title: 'T', text: 'body', truncated: true }),
  )
  expect(await fetchPage(env, 'https://example.com/', false)).toEqual({
    kind: 'text',
    title: 'T',
    text: 'body',
    truncated: true,
  })
  expect(seen).toEqual([
    { auth: 'Bearer s3', body: { url: 'https://example.com/' } },
  ])
})

test('screenshot: asks for one and answers the bytes', async () => {
  const { env, seen } = worker(new Response(new Uint8Array([1, 2, 3])))
  expect(await fetchPage(env, 'https://example.com/', true)).toEqual({
    kind: 'png',
    bytes: new Uint8Array([1, 2, 3]),
  })
  expect(seen[0].body).toEqual({
    url: 'https://example.com/',
    screenshot: true,
  })
})

test("an error status becomes the browser's reason", async () => {
  const { env } = worker(new Response('page timed out', { status: 504 }))
  expect(await fetchPage(env, 'https://example.com/', false)).toEqual({
    kind: 'error',
    message: 'the browser answered 504: page timed out',
  })
})

test('no binding or secret: refused without a request', async () => {
  expect(await fetchPage({}, 'https://example.com/', false)).toEqual({
    kind: 'error',
    message: 'this box has no browser (BROWSER is not bound)',
  })
})

test("a browser that doesn't answer times out", async () => {
  const BROWSER = {
    fetch: (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) =>
        init.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason),
        ),
      ),
  } as unknown as Fetcher
  const page = await fetchWith(
    { BROWSER, BROWSER_SECRET: 's' },
    'https://example.com/',
    false,
    { timeoutMs: 50 },
  )
  expect(page).toEqual({
    kind: 'error',
    message: "the browser didn't answer in 0.05 s",
  })
})

test('a cancelled call stops at once and says so', async () => {
  const BROWSER = {
    fetch: (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) =>
        init.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason),
        ),
      ),
  } as unknown as Fetcher
  const stop = new AbortController()
  const page = fetchWith(
    { BROWSER, BROWSER_SECRET: 's' },
    'https://example.com/',
    false,
    { timeoutMs: 60_000, signal: stop.signal },
  )
  stop.abort()
  expect(await page).toEqual({
    kind: 'error',
    message: 'stopped before the browser answered',
  })
})
