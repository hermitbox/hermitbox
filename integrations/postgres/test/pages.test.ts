// SPDX-License-Identifier: Apache-2.0
/** The page file system on its own, and real Postgres (PGlite in Bun) running on it. */
import { expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'
import { ERRNO_CODES } from '@electric-sql/pglite/basefs'
import { PAGE_BYTES, PagesFs } from '../src/pages.ts'
import { memoryStore } from './store.ts'

const pageRows = (store: ReturnType<typeof memoryStore>, path: string) =>
  store
    .exec('SELECT n FROM pg_page WHERE path = ? ORDER BY n', path)
    .toArray()
    .map((row) => Number(row.n))

function readAll(fs: PagesFs, path: string) {
  const size = fs.lstat(path).size
  const out = new Uint8Array(size)
  const fd = fs.open(path)
  fs.read(fd, out, 0, size, 0)
  fs.close(fd)
  return out
}

test('a write across pages reads back, and a gap reads as zeros', () => {
  const store = memoryStore()
  const fs = new PagesFs(store)
  const fd = fs.open('/f', 'w')
  const bytes = new Uint8Array(PAGE_BYTES + 100).map((_, i) => (i % 250) + 1)
  fs.write(fd, bytes, 0, bytes.length, PAGE_BYTES * 2 - 50)
  fs.close(fd)
  const all = readAll(fs, '/f')
  expect(all.length).toBe(PAGE_BYTES * 3 + 50)
  expect(all.subarray(0, PAGE_BYTES * 2 - 50).every((b) => b === 0)).toBe(true)
  expect(all.subarray(PAGE_BYTES * 2 - 50)).toEqual(bytes)
})

test('dirty pages reach SQLite on flush, and pages of zeros never do', () => {
  const store = memoryStore()
  const fs = new PagesFs(store)
  const fd = fs.open('/wal', 'w')
  fs.write(fd, new Uint8Array(PAGE_BYTES * 4), 0, PAGE_BYTES * 4, 0)
  fs.write(fd, new Uint8Array([7]), 0, 1, PAGE_BYTES * 2)
  fs.close(fd)
  expect(pageRows(store, '/wal')).toEqual([])
  fs.flush()
  expect(pageRows(store, '/wal')).toEqual([2])
  expect(new PagesFs(store).lstat('/wal').size).toBe(PAGE_BYTES * 4)
})

test('a write takes the heap ArrayBuffer PGlite passes, at its offset', () => {
  const fs = new PagesFs(memoryStore())
  const heap = new Uint8Array(64)
  heap.set([1, 2, 3], 40)
  const fd = fs.open('/f', 'w')
  fs.write(fd, heap.buffer, 40, 3, 0)
  fs.close(fd)
  expect([...readAll(fs, '/f')]).toEqual([1, 2, 3])
})

test('truncate drops whole pages and zeroes the cut page past the end', () => {
  const store = memoryStore()
  const fs = new PagesFs(store)
  const fd = fs.open('/f', 'w')
  const ones = new Uint8Array(PAGE_BYTES * 3).fill(1)
  fs.write(fd, ones, 0, ones.length, 0)
  fs.close(fd)
  fs.flush()
  fs.truncate('/f', PAGE_BYTES + 10)
  fs.flush()
  expect(pageRows(store, '/f')).toEqual([0, 1])
  fs.truncate('/f', PAGE_BYTES * 2)
  const all = readAll(fs, '/f')
  expect(all.subarray(PAGE_BYTES, PAGE_BYTES + 10).every((b) => b === 1)).toBe(
    true,
  )
  expect(all.subarray(PAGE_BYTES + 10).every((b) => b === 0)).toBe(true)
})

test('rename moves a directory with its files and their pages', () => {
  const store = memoryStore()
  const fs = new PagesFs(store)
  fs.mkdir('/a/b', { recursive: true })
  fs.writeFile('/a/b/c', 'hello')
  fs.rename('/a', '/z')
  expect(fs.readdir('/')).toEqual(['z'])
  expect(fs.readdir('/z/b')).toEqual(['c'])
  expect(new TextDecoder().decode(readAll(fs, '/z/b/c'))).toBe('hello')
  expect(() => fs.lstat('/a/b/c')).toThrow()
  expect(pageRows(store, '/a/b/c')).toEqual([])
})

test('missing files and wrong kinds fail with the errno Emscripten expects', () => {
  const fs = new PagesFs(memoryStore())
  fs.mkdir('/d')
  const errno = (body: () => unknown) => {
    try {
      body()
    } catch (error) {
      return (error as { code: number }).code
    }
    return 0
  }
  expect(errno(() => fs.open('/nope'))).toBe(ERRNO_CODES.ENOENT)
  expect(errno(() => fs.open('/d'))).toBe(ERRNO_CODES.EISDIR)
  expect(errno(() => fs.mkdir('/d'))).toBe(ERRNO_CODES.EEXIST)
  fs.writeFile('/d/f', 'x')
  expect(errno(() => fs.rmdir('/d'))).toBe(ERRNO_CODES.ENOTEMPTY)
})

test('Postgres runs on the pages and finds its data again after a restart', async () => {
  const store = memoryStore()
  const first = await PGlite.create({ fs: new PagesFs(store) })
  await first.exec(
    "CREATE TABLE notes (id serial, body text); INSERT INTO notes (body) SELECT 'n' || g FROM generate_series(1, 500) g",
  )
  await first.close()
  const pages = Number(
    store.exec('SELECT count(*) AS n FROM pg_page').toArray()[0].n,
  )
  expect(pages).toBeGreaterThan(100)
  const fs = new PagesFs(store)
  expect(fs.initialized).toBe(true)
  const again = await PGlite.create({ fs })
  const rows = await again.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM notes',
  )
  expect(rows.rows[0].n).toBe(500)
  await again.close()
}, 120_000)

test('a table past the quota fails with disk_full, and dropping it makes room', async () => {
  const pg = await PGlite.create({
    fs: new PagesFs(memoryStore(), { quotaBytes: 40 * 1024 * 1024 }),
  })
  await pg.exec('CREATE TABLE big (filler text)')
  const fill = () =>
    pg.exec(
      "INSERT INTO big SELECT repeat('x', 1800) FROM generate_series(1, 4000)",
    )
  let failure: { code?: string } | undefined
  for (let i = 0; i < 20 && !failure; i++)
    await fill().catch((error) => {
      failure = error
    })
  expect(failure?.code).toBe('53100')
  await pg.exec('DROP TABLE big')
  await pg.exec('CREATE TABLE small (a int); INSERT INTO small VALUES (1)')
  const rows = await pg.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM small',
  )
  expect(rows.rows[0].n).toBe(1)
  await pg.close()
}, 120_000)
