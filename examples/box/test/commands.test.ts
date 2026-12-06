/** Tests of `hbx`, the guest command the Durable Object answers. */
import { expect, test } from 'bun:test'
import type { HostCommandContext } from 'unkernel/web'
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

function run(args: string[], sleep = () => {}) {
  let err = ''
  const ctx = {
    args,
    stderr: new WritableStream<Uint8Array | string>({
      write(chunk) {
        err +=
          typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)
      },
    }),
  } as unknown as HostCommandContext
  return Promise.resolve(hbx(() => facts, sleep)(ctx)).then((out) => ({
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
})
