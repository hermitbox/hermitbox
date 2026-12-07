// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `postgres` in a spec: resolved on the client and never sent; a local database refused by name,
 * since a sandbox never reaches this host's services; a Cloudflare one given its own token, a
 * DATABASE_URL and, when the spec has an allowlist, the Worker's host, with nothing else widened. */
import { expect, test } from 'bun:test'
import type { Sandbox } from 'hermitbox'
import type { DatabaseView } from '../src/db-serve.ts'
import {
  BRIDGE_PORT,
  type CloudDatabase,
  resolveSpec,
  SANDBOX_DATABASE_URL,
  startBridge,
} from '../src/db-spec.ts'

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
const HOST = 'hermitbox-db.someone.workers.dev'
const cloud: CloudDatabase = { wire: `wss://${HOST}/wire`, token: 'id.secret' }
const findCloud = async (name: string) => {
  if (name === 'dev') return cloud
  throw new Error(`No database called ${name}`)
}
const onCloudflare = { name: 'dev', on: 'cloudflare' }

test('a spec without postgres is sent as it is', async () => {
  const spec = { image: 'alpine:3.22', network: 'none' as const }
  expect(await resolveSpec(spec, find)).toEqual({ request: spec })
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
  await expect(
    resolveSpec(
      { postgres: { name: 'pr-9', on: 'cloudflare' } },
      find,
      findCloud,
    ),
  ).rejects.toThrow('make it with hermitbox db create pr-9 --on cloudflare')
})

test('a Cloudflare database gives the sandbox its token as a secret and a local DATABASE_URL', async () => {
  const resolved = await resolveSpec(
    { image: 'oven/bun:1', env: { APP: 'x' }, postgres: onCloudflare },
    find,
    findCloud,
  )
  expect(resolved.request).toEqual({
    image: 'oven/bun:1',
    env: { APP: 'x', DATABASE_URL: SANDBOX_DATABASE_URL },
    secrets: { HERMITBOX_PG_TOKEN: cloud.token },
  })
  expect(resolved.after).toBeFunction()
  // The token is a secret, sealed by control, never an environment value.
  expect(JSON.stringify(resolved.request.env)).not.toContain(cloud.token)
})

test("an egress allowlist gains only the Worker's host; network: none is refused", async () => {
  const allowed = await resolveSpec(
    { egress: { allow: ['registry.npmjs.org'] }, postgres: onCloudflare },
    find,
    findCloud,
  )
  expect(allowed.request.egress).toEqual({
    allow: ['registry.npmjs.org', HOST],
  })
  await expect(
    resolveSpec({ network: 'none', postgres: onCloudflare }, find, findCloud),
  ).rejects.toThrow('network: none reaches nothing')
  await expect(
    resolveSpec(
      { env: { DATABASE_URL: 'x' }, postgres: onCloudflare },
      find,
      findCloud,
    ),
  ).rejects.toThrow('sets DATABASE_URL and HERMITBOX_PG_TOKEN itself')
})

/** A stand-in sandbox: `run` answers by command, and writes and spawns are recorded. */
function sandbox(runtime: string | undefined) {
  const wrote: string[] = []
  const spawned: string[][] = []
  const box = {
    run: async (command: string[]) =>
      command[0] === 'sh'
        ? { stdout: runtime ? `${runtime}\n` : '', code: runtime ? 0 : 1 }
        : { stdout: '', code: 0 },
    write: async (path: string) => {
      wrote.push(path)
    },
    spawn: async (command: string[]) => {
      spawned.push(command)
    },
  }
  return { box: box as unknown as Sandbox, wrote, spawned }
}

test("the bridge is written and started with the image's runtime, listening where DATABASE_URL points", async () => {
  const { box, wrote, spawned } = sandbox('/usr/local/bin/bun')
  await startBridge(box, 'dev', cloud)
  expect(wrote).toEqual(['/tmp/hermitbox-pg-bridge.mjs'])
  expect(spawned).toEqual([
    [
      '/usr/local/bin/bun',
      '/tmp/hermitbox-pg-bridge.mjs',
      cloud.wire,
      String(BRIDGE_PORT),
    ],
  ])
  // The token travels as the sandbox's secret, never as an argument.
  expect(JSON.stringify(spawned)).not.toContain(cloud.token)
})

test('an image with neither Bun nor Node is refused by name', async () => {
  const { box, wrote } = sandbox(undefined)
  await expect(startBridge(box, 'dev', cloud)).rejects.toThrow(
    'needs Bun or Node 22',
  )
  expect(wrote).toEqual([])
})
