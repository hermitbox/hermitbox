// SPDX-License-Identifier: Apache-2.0
/** A page cancelled by its deadline closes its target and its connection, and a page that
 * loads answers its text or PNG; driven by a fake engine that answers CDP as Kitesurf does. */
import { expect, test } from 'bun:test'
import { type Engine, render } from '../src/page.ts'

type Sent = { id: number; method: string; params: Record<string, unknown> }

/** A fake CDP engine. `load` false never fires Page.loadEventFired, as a page whose
 * subresource stalls. */
function fakeEngine({ load }: { load: boolean }) {
  const sent: Sent[] = []
  let closed = false
  const listeners = new Map<string, ((event: { data: string }) => void)[]>()
  const emit = (message: unknown) =>
    queueMicrotask(() => {
      for (const listener of listeners.get('message') ?? [])
        listener({ data: JSON.stringify(message) })
    })
  const socket = {
    accept() {},
    addEventListener(
      type: string,
      listener: (event: { data: string }) => void,
    ) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener])
    },
    send(data: string) {
      const message = JSON.parse(data) as Sent
      sent.push(message)
      const answers: Record<string, unknown> = {
        'Target.createTarget': { targetId: 'target-1' },
        'Target.attachToTarget': { sessionId: 'session-1' },
        'Page.navigate': { frameId: 'frame-1' },
        'Page.captureScreenshot': { data: btoa('\x89PNG\r\n\x1a\nimage') },
        'Runtime.evaluate': {
          result: { value: JSON.stringify(['A title', 'Some text']) },
        },
      }
      emit({ id: message.id, result: answers[message.method] ?? {} })
      if (message.method === 'Page.navigate' && load)
        emit({ method: 'Page.loadEventFired', params: {} })
    },
    close() {
      closed = true
    },
  }
  const engine: Engine = async () =>
    ({ webSocket: socket }) as unknown as Response
  return { engine, sent, closed: () => closed }
}

const URL_ = new URL('https://example.com/')

test('a page that never loads is cancelled by its deadline and closed', async () => {
  const fake = fakeEngine({ load: false })
  const deadline = new AbortController()
  const page = render(fake.engine, URL_, false, deadline.signal)
  await Bun.sleep(10)
  deadline.abort(new Error('deadline'))
  await expect(page).rejects.toThrow('deadline')
  expect(fake.sent.map((message) => message.method)).toContain(
    'Target.closeTarget',
  )
  expect(fake.closed()).toBe(true)
})

test('a page cancelled before it starts opens nothing', async () => {
  const fake = fakeEngine({ load: true })
  const deadline = new AbortController()
  deadline.abort(new Error('deadline'))
  await expect(
    render(fake.engine, URL_, false, deadline.signal),
  ).rejects.toThrow('deadline')
  expect(fake.sent).toEqual([])
})

test('a page that loads answers its text, then closes', async () => {
  const fake = fakeEngine({ load: true })
  const rendered = await render(
    fake.engine,
    URL_,
    false,
    new AbortController().signal,
  )
  expect(rendered).toEqual({
    kind: 'text',
    title: 'A title',
    text: 'Some text',
    truncated: false,
  })
  expect(fake.sent.at(-1)?.method).toBe('Target.closeTarget')
  expect(fake.closed()).toBe(true)
})

test('a page that loads answers its PNG', async () => {
  const fake = fakeEngine({ load: true })
  const rendered = await render(
    fake.engine,
    URL_,
    true,
    new AbortController().signal,
  )
  expect(rendered.kind).toBe('png')
  if (rendered.kind === 'png')
    expect([...rendered.png.subarray(1, 4)]).toEqual([80, 78, 71])
})
