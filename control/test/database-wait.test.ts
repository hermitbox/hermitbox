// SPDX-License-Identifier: AGPL-3.0-only
/** Control's start waits for a Postgres that isn't serving yet and stops at one that refuses it. */
import { afterEach, expect, test } from 'bun:test'
import { connect, createServer, type Server, type Socket } from 'node:net'
import pg from 'pg'
import { createPool, waitForDatabase } from '../src/database.ts'
import { SECOND_MS } from '../src/durations.ts'
import { hasDatabase } from './nodes.ts'

const servers: Server[] = []
const pools: pg.Pool[] = []
afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.end()))
  for (const server of servers.splice(0)) server.close()
})

/** A loopback port that cuts the first `cut` connections off, as Docker's port does while the
 * container's first start initialises, and passes the rest to `upstream` when there is one. */
async function front(cut: number, upstream?: URL) {
  let seen = 0
  const server = createServer((client: Socket) => {
    seen++
    if (seen <= cut || !upstream) {
      client.destroy()
      return
    }
    const target = connect(
      Number(upstream.port || 5432),
      upstream.hostname,
      () => {
        client.pipe(target)
        target.pipe(client)
      },
    )
    target.on('error', () => client.destroy())
    client.on('error', () => target.destroy())
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No port')
  return { port: address.port, seen: () => seen }
}

function pool(url: string) {
  const made = createPool(url, 1)
  pools.push(made)
  return made
}

test('a Postgres that keeps cutting control off is waited for, then given up', async () => {
  const cutting = await front(Number.MAX_SAFE_INTEGER)
  const started = Date.now()
  await expect(
    waitForDatabase(
      pool(`postgres://u:p@127.0.0.1:${cutting.port}/db`),
      SECOND_MS / 2,
      SECOND_MS / 10,
    ),
  ).rejects.toThrow()
  expect(Date.now() - started).toBeGreaterThanOrEqual(SECOND_MS / 3)
  expect(cutting.seen()).toBeGreaterThan(2)
})

test.skipIf(!hasDatabase)(
  'control starts once Postgres serves after cutting it off',
  async () => {
    const real = new URL(process.env.DATABASE_URL as string)
    const starting = await front(3, real)
    const url = new URL(real)
    url.hostname = '127.0.0.1'
    url.port = String(starting.port)
    await waitForDatabase(pool(url.href), 10 * SECOND_MS, SECOND_MS / 10)
    expect(starting.seen()).toBe(4)
  },
)

test.skipIf(!hasDatabase)(
  'a Postgres that refuses control is not asked again',
  async () => {
    const real = new URL(process.env.DATABASE_URL as string)
    const counting = await front(0, real)
    const url = new URL(real)
    url.hostname = '127.0.0.1'
    url.port = String(counting.port)
    url.password = 'not-the-password'
    const error = await waitForDatabase(
      pool(url.href),
      10 * SECOND_MS,
      SECOND_MS / 10,
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(pg.DatabaseError)
    expect(counting.seen()).toBe(1)
  },
)
