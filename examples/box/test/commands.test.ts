/** Tests of `hbx`, the guest command the Durable Object answers. */
import { expect, test } from 'bun:test'
import type { HostCommandContext } from 'unkernel/web'
import type { Page } from '../src/browser.ts'
import { type Facts, hbx, span } from '../src/commands.ts'

const facts: Facts = {
  name: 'box-7f3a',
  createdAt: Date.now() - 62_000,
  expiresAt: Date.now() + 838_000,
  awakeUsedMs: 41_000,
  awakeMs: 180_000,
  memoryMiB: 48,
  diskBytes: 2_293_760,
  diskQuota: 134_217_728,
  snapshotBytes: 20_972_083,
  wakes: 3,
  evictedWakes: 2,
  lastWakeMs: 151,
  lastWakeHow: 'restored from snapshot, object had left memory',
}

let page: Page = { kind: 'error', message: 'no browser' }
const asked: [string, boolean][] = []
const browse = async (url: string, screenshot: boolean) => {
  asked.push([url, screenshot])
  return page
}

function run(args: string[], sleep = () => {}, tty = false) {
  let err = ''
  const ctx = {
    args,
    signal: new AbortController().signal,
    isTTY: { stdin: tty, stdout: tty, stderr: tty },
    stderr: new WritableStream<Uint8Array | string>({
      write(chunk) {
        err +=
          typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)
      },
    }),
  } as unknown as HostCommandContext
  return Promise.resolve(hbx(() => facts, sleep, browse)(ctx)).then((out) => ({
    out,
    err,
  }))
}

test('help lists the verbs; no verb means help', async () => {
  const { out } = await run([])
  expect(String(out)).toContain('hbx sleep')
  expect(String(out)).toContain('hbx stats')
})

test('stats reports what the object knows', async () => {
  const { out } = await run(['stats'])
  const text = String(out)
  expect(text).toContain('box-7f3a')
  expect(text).toContain('41s of 3m used')
  expect(text).toContain('3, 2 of them after the object had left memory')
  expect(text).toContain('151 ms from key to shell')
  expect(text).toContain('20.0 MiB in SQLite')
})

test('sleep answers first and sleeps after the command exits', async () => {
  let slept = false
  const { out } = await run(['sleep'], () => {
    slept = true
  })
  expect(String(out)).toContain('sleeping')
  expect(slept).toBe(false)
  await new Promise((r) => setTimeout(r, 300))
  expect(slept).toBe(true)
})

test('an unknown verb exits 2 with a message on stderr', async () => {
  const { out, err } = await run(['fly'])
  expect(out).toBe(2)
  expect(err).toContain('no verb "fly"')
})

test('span reads like a clock', () => {
  expect(span(41_000)).toBe('41s')
  expect(span(362_000)).toBe('6m 2s')
  expect(span(900_000)).toBe('15m')
  expect(span(86_400_000)).toBe('24h')
  expect(span(5_400_000)).toBe('1h 30m')
  expect(span(3 * 86_400_000 + 3_600_000)).toBe('3d 1h')
})

test('browse prints the page title and text', async () => {
  page = {
    kind: 'text',
    title: 'Example',
    text: 'Hello there',
    truncated: false,
  }
  const { out } = await run(['browse', 'https://example.com/'])
  expect(String(out)).toBe('Example\n\nHello there\n')
  expect(asked.at(-1)).toEqual(['https://example.com/', false])
})

test('browse cuts a long page and says so', async () => {
  page = { kind: 'text', title: '', text: 'x'.repeat(70_000), truncated: false }
  const { out } = await run(['browse', 'https://example.com/'])
  expect(String(out)).toContain('[the page goes on; cut here]')
  expect(String(out).length).toBeLessThan(70_000)
})

test('shot returns the PNG bytes, and refuses a terminal', async () => {
  page = { kind: 'png', bytes: new Uint8Array([137, 80, 78, 71]) }
  const piped = await run(['shot', 'https://example.com/'])
  expect(piped.out).toEqual(new Uint8Array([137, 80, 78, 71]))
  expect(asked.at(-1)).toEqual(['https://example.com/', true])
  const tty = await run(['shot', 'https://example.com/'], () => {}, true)
  expect(tty.out).toBe(2)
  expect(tty.err).toContain('> page.png')
})

test('a refused page is an error with the reason', async () => {
  page = { kind: 'error', message: 'this box has fetched its 20 pages' }
  const { out, err } = await run(['browse', 'https://example.com/'])
  expect(out).toBe(1)
  expect(err).toContain('fetched its 20 pages')
})

test('browse without a URL shows its usage', async () => {
  const { out, err } = await run(['browse'])
  expect(out).toBe(2)
  expect(err).toContain('usage: hbx browse URL')
})
