// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `hermitbox db`'s supervisor end to end on a temporary directory: a database is made, takes
 * connections from a real Postgres client, forks into an independent copy, sleeps when idle, wakes
 * on the next connection and is deleted with its data. */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SQL } from 'bun'
import { Names } from '../src/db-names.ts'
import { Supervisor, selfCommand } from '../src/db-serve.ts'
import {
  checkName,
  type DbPaths,
  dataDir,
  nextPort,
  readRecord,
  writeRecord,
} from '../src/db-store.ts'

const root = mkdtempSync(join(tmpdir(), 'hermitbox-db-'))
const paths: DbPaths = {
  root,
  record: join(root, 'databases.json'),
  socket: join(root, 'db.sock'),
  lock: join(root, 'db.lock'),
  log: join(root, 'db.log'),
}
// Asleep as soon as nothing is connected, so the test sees a sweep without waiting minutes.
const supervisor = new Supervisor(paths, 1, [
  process.execPath,
  new URL('../src/main.ts', import.meta.url).pathname,
])

beforeAll(() => supervisor.start())
afterAll(async () => {
  await supervisor.stop()
  await rm(root, { recursive: true, force: true })
})

async function query<T>(url: string, run: (sql: SQL) => Promise<T>) {
  const sql = new SQL(url, { max: 1 })
  try {
    return await run(sql)
  } finally {
    await sql.close()
  }
}

test('a database takes connections, and a fork is a copy that goes its own way', async () => {
  const dev = await supervisor.create('dev')
  expect(dev.url).toMatch(
    new RegExp(
      `^postgres://postgres:[\\w-]{43}@127\\.0\\.0\\.1:${dev.port}/postgres$`,
    ),
  )
  expect(dev).not.toHaveProperty('password')
  expect(dev.state).toBe('asleep')
  await query(dev.url, async (sql) => {
    await sql`CREATE TABLE notes (body text)`
    await sql`INSERT INTO notes VALUES ('first')`
  })
  expect(supervisor.get('dev').state).toBe('awake')

  const fork = await supervisor.fork('dev', 'pr-42')
  expect(fork.forkOf).toBe('dev')
  expect(fork.port).not.toBe(dev.port)
  await query(fork.url, (sql) => sql`INSERT INTO notes VALUES ('fork only')`)
  const bodies = (url: string) =>
    query(url, async (sql) =>
      (await sql`SELECT body FROM notes ORDER BY body`).map(
        (row: { body: string }) => row.body,
      ),
    )
  expect(await bodies(dev.url)).toEqual(['first'])
  expect(await bodies(fork.url)).toEqual(['first', 'fork only'])
})

test('a client without the password is refused before the database wakes', async () => {
  const dev = await supervisor.sleep('dev')
  const url = new URL(dev.url)
  const wrong = new URL(dev.url)
  wrong.password = 'not-the-password'
  const none = new URL(dev.url)
  none.password = ''
  for (const refused of [wrong, none])
    await expect(
      query(refused.toString(), (sql) => sql`SELECT 1`),
    ).rejects.toThrow()
  expect(supervisor.get('dev').state).toBe('asleep')
  expect(url.password).not.toBe('')
})

test('a client that sends more than a startup before proving the password is cut off', async () => {
  const { port } = supervisor.get('dev')
  const closed = await new Promise<boolean>((resolve) => {
    const socket = connect(port, '127.0.0.1', () => {
      // A startup that says it is as long as it may be and never ends.
      const header = new Uint8Array(8)
      new DataView(header.buffer).setInt32(0, 0x7fffffff)
      socket.write(header)
      const filler = new Uint8Array(4096)
      const timer = setInterval(() => socket.write(filler), 1)
      socket.on('close', () => {
        clearInterval(timer)
        resolve(true)
      })
      setTimeout(() => {
        clearInterval(timer)
        socket.destroy()
        resolve(false)
      }, 5000)
    })
    socket.on('error', () => undefined)
  })
  expect(closed).toBe(true)
  expect(supervisor.get('dev').state).toBe('asleep')
})

test('a flood of packets that are not Postgres is closed without a line in the log', async () => {
  const { port } = supervisor.get('dev')
  const logged = spyOn(console, 'error')
  try {
    const bad = [
      Uint8Array.of(0, 0, 0, 4),
      Uint8Array.of(0, 0, 0, 8, 0, 0xbc, 0x61, 0x4e),
      Uint8Array.of(0, 0, 0, 16, 4, 0xd2, 0x16, 0x2e, 0, 0, 0, 0, 0, 0, 0, 0),
    ]
    const closed = await Promise.all(
      Array.from(
        { length: 300 },
        (_, at) =>
          new Promise<boolean>((resolve) => {
            const socket = connect(port, '127.0.0.1', () =>
              socket.write(bad[at % bad.length] as Uint8Array),
            )
            socket.on('error', () => undefined)
            socket.on('close', () => resolve(true))
            setTimeout(() => {
              socket.destroy()
              resolve(false)
            }, 5000)
          }),
      ),
    )
    expect(closed.every(Boolean)).toBe(true)
    expect(logged).not.toHaveBeenCalled()
  } finally {
    logged.mockRestore()
  }
  expect(supervisor.get('dev').state).toBe('asleep')
})

test('a database recorded without a password is given one, once', async () => {
  const other = mkdtempSync(join(tmpdir(), 'hermitbox-db-old-'))
  const old: DbPaths = { ...paths, root: other, record: join(other, 'r.json') }
  mkdirSync(other, { recursive: true })
  await Bun.write(
    old.record,
    JSON.stringify([{ name: 'a', port: 1, createdAt: '', forkOf: null }]),
  )
  const [given] = readRecord(old)
  expect(given.password).toMatch(/^[\w-]{43}$/)
  expect(readRecord(old)[0].password).toBe(given.password)
  await rm(other, { recursive: true, force: true })
})

test('a database sleeps and the next connection wakes it with its data', async () => {
  const dev = await supervisor.sleep('dev')
  expect(dev.state).toBe('asleep')
  const count = await query(
    dev.url,
    async (sql) => (await sql`SELECT count(*)::int AS n FROM notes`)[0].n,
  )
  expect(count).toBe(1)
  expect(supervisor.get('dev').state).toBe('awake')
})

test('names are checked, taken names refused, and rm deletes the data', async () => {
  expect(() => checkName('Dev')).toThrow('lowercase letter')
  expect(() => checkName('')).toThrow()
  await expect(supervisor.create('dev')).rejects.toThrow('already exists')
  await supervisor.rm('pr-42')
  expect(existsSync(dataDir(paths, 'pr-42'))).toBe(false)
  expect(supervisor.list().map((one) => one.name)).toEqual(['dev'])
  expect(() => supervisor.get('pr-42')).toThrow('No database called pr-42')
})

test('a new database takes the first port nothing holds', async () => {
  const held = [
    { name: 'a', port: 54320, createdAt: '', forkOf: null, password: 'p' },
  ]
  expect(await nextPort(held, async (port) => port !== 54321)).toBe(54322)
})

test('clients that prepare the same names at once, and again after a reconnect, do not collide', async () => {
  const { url } = supervisor.get('dev')
  const one = new SQL(url, { max: 1 })
  const two = new SQL(url, { max: 1 })
  const read = (sql: SQL) =>
    sql`SELECT count(*)::int AS n FROM notes WHERE body <> ${'x'}`
  expect((await read(one))[0].n).toBe(1)
  expect((await read(two))[0].n).toBe(1)
  await one.close()
  const three = new SQL(url, { max: 1 })
  expect((await read(three))[0].n).toBe(1)
  await two.close()
  await three.close()
})

test('a renamed message may arrive cut across chunks', () => {
  const names = new Names('h1_')
  const startup = new Uint8Array(8)
  new DataView(startup.buffer).setInt32(0, 8)
  new DataView(startup.buffer).setInt32(4, 196608)
  expect(names.push(startup)).toEqual(startup)
  const body = new TextEncoder().encode('P0\0SELECT 1\0\0\0')
  const parse = new Uint8Array(5 + body.length)
  parse[0] = 'P'.charCodeAt(0)
  new DataView(parse.buffer).setInt32(1, 4 + body.length)
  parse.set(body, 5)
  expect(names.push(parse.subarray(0, 7)).length).toBe(0)
  const out = names.push(parse.subarray(7))
  expect(new TextDecoder().decode(out.subarray(5))).toStartWith(
    'h1_P0\0SELECT 1',
  )
  expect(new DataView(out.buffer).getInt32(1)).toBe(out.length - 1)
  expect([...names.statements]).toEqual(['h1_P0'])
})

test('a frame whose length is impossible is refused, not looped on', () => {
  const names = new Names('h2_')
  const startup = new Uint8Array(8)
  new DataView(startup.buffer).setInt32(0, 8)
  new DataView(startup.buffer).setInt32(4, 196608)
  names.push(startup)
  const bad = new Uint8Array([81, 0xff, 0xff, 0xff, 0xff])
  expect(() => names.push(bad)).toThrow('cannot be -1 bytes')
  expect(() => new Names('h3_').push(new Uint8Array(8))).toThrow(
    'startup message cannot be 0 bytes',
  )
})

test('a connection during a sleep waits for it, and a sleep during a fork waits for the copy', async () => {
  const { url } = supervisor.get('dev')
  const count = () =>
    query(
      url,
      async (sql) => (await sql`SELECT count(*)::int AS n FROM notes`)[0].n,
    )
  await count()
  // Sleep and connect at once: the connection gets a backend started after the old one ended.
  const [, n] = await Promise.all([supervisor.sleep('dev'), count()])
  expect(n).toBe(1)
  // Fork a sleeping database while connections wake it: the copy is whole and both answer.
  await supervisor.sleep('dev')
  const [fork, again] = await Promise.all([
    supervisor.fork('dev', 'pr-43'),
    count(),
  ])
  expect(again).toBe(1)
  expect(
    await query(
      fork.url,
      async (sql) => (await sql`SELECT count(*)::int AS n FROM notes`)[0].n,
    ),
  ).toBe(1)
  await supervisor.rm('pr-43')
})

test('rm ends a database that a client still holds open, and the next verb is not held up', async () => {
  const held = await supervisor.fork('dev', 'pr-44')
  const sql = new SQL(held.url, { max: 1 })
  await sql`SELECT 1`
  await supervisor.rm('pr-44')
  await expect(sql`SELECT 1`).rejects.toThrow()
  await sql.close().catch(() => undefined)
  const next = await supervisor.fork('dev', 'pr-45')
  expect(next.state).toBe('asleep')
  await supervisor.rm('pr-45')
})

test('a create that fails leaves no record and no files, and can be tried again', async () => {
  const other = mkdtempSync(join(tmpdir(), 'hermitbox-db-fail-'))
  const failing: DbPaths = {
    ...paths,
    root: other,
    record: join(other, 'databases.json'),
  }
  // A backend that cannot start: create's init fails.
  const broken = new Supervisor(failing, 1, ['/bin/false'])
  await broken.start()
  await expect(broken.create('dev')).rejects.toThrow('backend failed')
  expect(readRecord(failing)).toEqual([])
  expect(existsSync(dataDir(failing, 'dev'))).toBe(false)
  await expect(broken.create('dev')).rejects.toThrow('backend failed')
  expect(readRecord(failing)).toEqual([])
  await rm(other, { recursive: true, force: true })
})

test('a supervisor that cannot hold every port lets go of the ones it held', async () => {
  const other = mkdtempSync(join(tmpdir(), 'hermitbox-db-ports-'))
  const taken: DbPaths = {
    ...paths,
    root: other,
    record: join(other, 'databases.json'),
  }
  const blocker = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data() {} },
  })
  // A port nothing holds: the system's choice, let go at once.
  const probe = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data() {} },
  })
  const free = probe.port
  probe.stop(true)
  writeRecord(taken, [
    { name: 'a', port: free, createdAt: '', forkOf: null, password: 'p' },
    {
      name: 'b',
      port: blocker.port,
      createdAt: '',
      forkOf: null,
      password: 'p',
    },
  ])
  await expect(
    new Supervisor(taken, 1, ['/bin/false']).start(),
  ).rejects.toThrow()
  // The first port is free again.
  const again = Bun.listen({
    hostname: '127.0.0.1',
    port: free,
    socket: { data() {} },
  })
  again.stop(true)
  blocker.stop(true)
  await rm(other, { recursive: true, force: true })
})

test('COPY FROM STDIN is refused by Postgres, and the database goes on serving', async () => {
  const { url } = supervisor.get('dev')
  const sql = new SQL(url, { max: 1 })
  const refused = await sql
    .unsafe('COPY notes FROM STDIN')
    .catch((error) => error)
  expect(String(refused)).toContain('COPY FROM STDIN is not supported here')
  expect((await sql`SELECT count(*)::int AS n FROM notes`)[0].n).toBe(1)
  await sql.close()
})

test('stop lets a create under way finish, and refuses a new one', async () => {
  const other = mkdtempSync(join(tmpdir(), 'hermitbox-db-stop-'))
  const stopping: DbPaths = {
    ...paths,
    root: other,
    record: join(other, 'databases.json'),
  }
  const local = new Supervisor(stopping, 1, [
    process.execPath,
    new URL('../src/main.ts', import.meta.url).pathname,
  ])
  await local.start()
  const making = local.create('late')
  await Bun.sleep(50)
  await local.stop()
  // The create had its turn before stop returned: its record and files are whole.
  expect((await making).name).toBe('late')
  expect(readRecord(stopping).map((one) => one.name)).toEqual(['late'])
  await expect(local.create('later')).rejects.toThrow('stopping')
  await local.rm('late').catch(() => undefined)
  await rm(other, { recursive: true, force: true })
})

test('an rm whose record cannot be written changes nothing and can be retried', async () => {
  await supervisor.fork('dev', 'pr-46')
  // The record's next version cannot be written: a directory sits where its file would go.
  mkdirSync(`${paths.record}.next`)
  await expect(supervisor.rm('pr-46')).rejects.toThrow()
  expect(supervisor.get('pr-46').name).toBe('pr-46')
  expect(readRecord(paths).map((one) => one.name)).toContain('pr-46')
  await rm(`${paths.record}.next`, { recursive: true })
  await supervisor.rm('pr-46')
  expect(readRecord(paths).map((one) => one.name)).not.toContain('pr-46')
})

test('a large message in many chunks is put together once, quickly', () => {
  const names = new Names('h4_')
  const startup = new Uint8Array(8)
  new DataView(startup.buffer).setInt32(0, 8)
  new DataView(startup.buffer).setInt32(4, 196608)
  names.push(startup)
  const body = new TextEncoder().encode(
    `SELECT '${'x'.repeat(32 * 1024 * 1024)}'\0`,
  )
  const query = new Uint8Array(5 + body.length)
  query[0] = 'Q'.charCodeAt(0)
  new DataView(query.buffer).setInt32(1, 4 + body.length)
  query.set(body, 5)
  const started = performance.now()
  let out: Uint8Array = new Uint8Array(0)
  for (let at = 0; at < query.length; at += 64 * 1024) {
    const got = names.push(query.subarray(at, at + 64 * 1024))
    if (got.length) out = got
  }
  expect(out.length).toBe(query.length)
  expect(out[out.length - 3]).toBe('x'.charCodeAt(0))
  expect(performance.now() - started).toBeLessThan(5000)
})

test('the CLI starts itself through the bundle wrapper, never its loader', () => {
  const before = process.env.HERMITBOX_BUNDLE_DIR
  try {
    process.env.HERMITBOX_BUNDLE_DIR = '/opt/hermitbox/bundle'
    expect(selfCommand()).toEqual(['/opt/hermitbox/bundle/bin/hermitbox'])
    delete process.env.HERMITBOX_BUNDLE_DIR
    expect(selfCommand()).toEqual([process.execPath, Bun.main])
  } finally {
    if (before === undefined) delete process.env.HERMITBOX_BUNDLE_DIR
    else process.env.HERMITBOX_BUNDLE_DIR = before
  }
})
