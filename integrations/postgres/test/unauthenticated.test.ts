// SPDX-License-Identifier: Apache-2.0
/** What a client may send a host-side listener before it proves the password: the check alone,
 * and the bridge (`bridge.ts`) closing a client that breaks it without a word to its log. */
import { afterAll, expect, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { connect, type Socket } from 'node:net'
import { listen } from '../bridge.ts'
import { MAX_STARTUP_BYTES, UNAUTHENTICATED_BYTES } from '../src/wire.ts'
import {
  CANCEL_REQUEST,
  GSSENC_REQUEST,
  PROTOCOL_3,
  SSL_REQUEST,
  socketReadable,
  socketWritable,
  Unauthenticated,
} from '../unauthenticated.ts'

/** An untyped startup-phase message: its length, its code, then `body`. */
function untyped(code: number, body = new Uint8Array(0), length?: number) {
  const message = new Uint8Array(8 + body.length)
  const view = new DataView(message.buffer)
  view.setInt32(0, length ?? message.length)
  view.setInt32(4, code)
  message.set(body, 8)
  return message
}

const startup = untyped(
  PROTOCOL_3,
  new TextEncoder().encode('user\0postgres\0database\0postgres\0\0'),
)

/** A password message: 'p', its length, then `body`. */
function password(body: string) {
  const bytes = new TextEncoder().encode(body)
  const message = new Uint8Array(5 + bytes.length)
  message[0] = 'p'.charCodeAt(0)
  new DataView(message.buffer).setInt32(1, 4 + bytes.length)
  message.set(bytes, 5)
  return message
}

test('an SSL request, a startup and password messages pass whole, in any chunks', () => {
  const check = new Unauthenticated()
  const all = new Uint8Array([
    ...untyped(SSL_REQUEST),
    ...startup,
    ...password('n,,n=,r=abc'),
  ])
  const passed: number[] = []
  for (let at = 0; at < all.length; at += 3) {
    const checked = check.check(all.subarray(at, at + 3))
    expect(checked.ok).toBe(true)
    if (checked.ok) passed.push(...checked.pass)
  }
  expect(new Uint8Array(passed)).toEqual(all)
})

test('a GSSAPI encryption request is answered N and goes no further', () => {
  const checked = new Unauthenticated().check(untyped(GSSENC_REQUEST))
  expect(checked).toEqual({
    ok: true,
    pass: new Uint8Array(0),
    reply: Uint8Array.of('N'.charCodeAt(0)),
  })
})

test('what is not Postgres protocol 3.0 before the password closes the connection', () => {
  const refused = [
    // A length shorter than a length and a code.
    Uint8Array.of(0, 0, 0, 4),
    // Protocol 2.0, and a code nobody defines.
    untyped(0x00020000, new Uint8Array([0])),
    untyped(12345678),
    // Longer than Postgres takes a startup packet.
    untyped(PROTOCOL_3, new Uint8Array(0), MAX_STARTUP_BYTES + 1),
    // Parameters with no closing NUL.
    untyped(PROTOCOL_3, new TextEncoder().encode('user\0postgres')),
    // The gateway has no cancel, so a cancel request is closed rather than passed on.
    untyped(CANCEL_REQUEST, new Uint8Array(8)),
  ]
  for (const bytes of refused)
    expect(new Unauthenticated().check(bytes).ok).toBe(false)
  // After the startup, only password messages.
  const check = new Unauthenticated()
  expect(check.check(startup).ok).toBe(true)
  expect(check.check(Uint8Array.of(0x51, 0, 0, 0, 4)).ok).toBe(false)
})

test('more than a startup and an exchange before the password closes the connection', () => {
  const check = new Unauthenticated()
  expect(check.check(startup).ok).toBe(true)
  const big = password('x'.repeat(UNAUTHENTICATED_BYTES))
  expect(check.check(big).ok).toBe(false)
})

const bridge = await listen(
  'ws://127.0.0.1:1/never',
  'token',
  0,
  'the-password',
)
afterAll(() => bridge.close())

test('the bridge closes a client that breaks the startup, and logs nothing for it', async () => {
  const logged = spyOn(console, 'error')
  try {
    for (const bytes of [
      Uint8Array.of(0, 0, 0, 4),
      untyped(12345678),
      untyped(CANCEL_REQUEST, new Uint8Array(8)),
    ]) {
      const closed = await new Promise<boolean>((resolve) => {
        const socket = connect(bridge.port, '127.0.0.1', () =>
          socket.write(bytes),
        )
        socket.on('error', () => undefined)
        socket.on('close', () => resolve(true))
        setTimeout(() => {
          socket.destroy()
          resolve(false)
        }, 2000)
      })
      expect(closed).toBe(true)
    }
    expect(logged).not.toHaveBeenCalled()
  } finally {
    logged.mockRestore()
  }
})

test('a client that resets its connection ends its own, not the bridge', async () => {
  for (const before of [new Uint8Array(0), startup]) {
    await new Promise<void>((resolve) => {
      const socket = connect(bridge.port, '127.0.0.1', () => {
        if (before.length) socket.write(before)
        setTimeout(() => {
          socket.resetAndDestroy()
          resolve()
        }, 50)
      })
      socket.on('error', () => undefined)
    })
  }
  await Bun.sleep(100)
  // The bridge still answers: a new client gets a password request.
  const answered = await new Promise<number>((resolve) => {
    const socket = connect(bridge.port, '127.0.0.1', () =>
      socket.write(startup),
    )
    socket.on('data', (chunk) => {
      resolve(chunk[0] as number)
      socket.destroy()
    })
    socket.on('error', () => resolve(-1))
  })
  expect(answered).toBe('R'.charCodeAt(0))
})

test("the gateway's writes wait for a slow client to take them", async () => {
  // A socket whose buffer is full: it takes the write and says to wait for drain.
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false,
    written: 0,
    write() {
      this.written++
      return false
    },
    end() {},
    destroy() {},
  })
  const writer = socketWritable(
    socket as unknown as Socket,
    () => true,
  ).getWriter()
  let done = false
  const first = writer.write(new Uint8Array(1)).then(() => {
    done = true
  })
  await Bun.sleep(20)
  expect(socket.written).toBe(1)
  expect(done).toBe(false)
  socket.emit('drain')
  await first
  expect(done).toBe(true)
  // A socket that closes instead releases the write too.
  const second = writer.write(new Uint8Array(1))
  socket.emit('close')
  await second
})

test('a client that sends faster than the gateway reads is paused, and resumed as it reads', async () => {
  const socket = Object.assign(new EventEmitter(), {
    paused: 0,
    resumed: 0,
    pause() {
      this.paused++
    },
    resume() {
      this.resumed++
    },
  })
  const feed = socketReadable(socket as unknown as Socket)
  const reader = feed.readable.getReader()
  const chunk = new Uint8Array(16 * 1024)
  for (let at = 0; at < 4; at++) feed.push(chunk)
  // 64 KiB wait: the socket is paused, not read further.
  expect(socket.paused).toBeGreaterThan(0)
  const before = socket.resumed
  await reader.read()
  await Bun.sleep(0)
  expect(socket.resumed).toBeGreaterThan(before)
  // Once closed, reading no longer resumes it.
  feed.close()
  const after = socket.resumed
  while (!(await reader.read()).done) {}
  expect(socket.resumed).toBe(after)
})
