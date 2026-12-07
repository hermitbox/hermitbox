// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `postgres` in a spec: resolved on the client and never sent, and a local database refused by
 * name, since a sandbox never reaches this host's services. */
import { expect, test } from 'bun:test'
import type { DatabaseView } from '../src/db-serve.ts'
import { resolveSpec } from '../src/db-spec.ts'

const dev: DatabaseView = {
  name: 'dev',
  port: 54320,
  createdAt: '',
  forkOf: null,
  url: 'postgres://postgres@127.0.0.1:54320/postgres',
  state: 'asleep',
  connections: 0,
}
const find = async (name: string) => {
  if (name === 'dev') return dev
  throw new Error(`No database called ${name}`)
}

test('a spec without postgres is sent as it is', async () => {
  const spec = { image: 'alpine:3.22', network: 'none' as const }
  expect(await resolveSpec(spec, find)).toEqual(spec)
})

test('a local database is refused by name, with what is missing', async () => {
  const refused = await resolveSpec({ postgres: 'dev' }, find).catch(
    (error: Error) => error.message,
  )
  expect(refused).toContain('postgres: dev is a database on this machine')
  expect(refused).toContain("never reaches this host's services")
  expect(refused).toContain('Missing: a relay')
})

test('an unknown or malformed name says how to make one', async () => {
  await expect(resolveSpec({ postgres: 'pr-9' }, find)).rejects.toThrow(
    'No database called pr-9; make it with hermitbox db create pr-9',
  )
  await expect(resolveSpec({ postgres: 7 }, find)).rejects.toThrow(
    'postgres is the name of a database',
  )
  await expect(resolveSpec({ postgres: 'Dev' }, find)).rejects.toThrow(
    'lowercase letter',
  )
})
