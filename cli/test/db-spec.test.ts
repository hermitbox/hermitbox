// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `postgres` in a spec: resolved on the client and never sent; a local database refused by name,
 * since a sandbox never reaches this host's services; a Cloudflare one given its own token, a
 * DATABASE_URL and, when the spec has an allowlist, the Worker's host, with nothing else widened. */
import { expect, test } from 'bun:test'
import type { Sandbox } from 'hermitbox'
import { SECOND_MS } from '../../control/src/durations.ts'
import bridgeSource from '../../integrations/postgres/bridge.bundle.txt' with {
  type: 'text',
}
import type { DatabaseView } from '../src/db-serve.ts'
import {
  afterBridge,
  BRIDGE_FILE,
  BRIDGE_PORT,
  BRIDGE_PROCESS,
  bridgeProcess,
  type CloudDatabase,
  placeBridge,
  resolveSpec,
  sandboxDatabaseUrl,
} from '../src/db-spec.ts'

const BRIDGE = BRIDGE_FILE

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
  const password = resolved.request.secrets?.HERMITBOX_PG_PASSWORD ?? ''
  // 32 random bytes, URL-safe: a password the bridge asks every client for.
  expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(resolved.request).toEqual({
    image: 'oven/bun:1',
    env: { APP: 'x' },
    secrets: {
      HERMITBOX_PG_TOKEN: cloud.token,
      HERMITBOX_PG_PASSWORD: password,
      DATABASE_URL: sandboxDatabaseUrl(password),
    },
    processes: [bridgeProcess(BRIDGE, cloud.wire)],
  })
  expect(resolved.after).toBeFunction()
  // Token, password and the URL holding it are secrets, sealed by control: never in env or argv.
  const visible = JSON.stringify([
    resolved.request.env,
    resolved.request.processes,
  ])
  expect(visible).not.toContain(cloud.token)
  expect(visible).not.toContain(password)
  // Each sandbox has its own.
  const again = await resolveSpec({ postgres: onCloudflare }, find, findCloud)
  expect(again.request.secrets?.HERMITBOX_PG_PASSWORD).not.toBe(password)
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
  ).rejects.toThrow(
    'sets DATABASE_URL, HERMITBOX_PG_TOKEN, HERMITBOX_PG_PASSWORD itself',
  )
  // The bridge's port is never exposed by the spec, publicly or privately.
  for (const audience of ['public', 'private'] as const)
    await expect(
      resolveSpec(
        {
          ports: [{ name: 'pg', port: BRIDGE_PORT, audience }],
          postgres: onCloudflare,
        },
        find,
        findCloud,
      ),
    ).rejects.toThrow(`can't expose port ${BRIDGE_PORT}`)
})

test('the bridge is a spec process: kept running on every boot, its file in the storage', async () => {
  const process = bridgeProcess(BRIDGE, cloud.wire)
  expect(process.name).toBe(BRIDGE_PROCESS)
  expect(process.command.slice(-3)).toEqual([
    BRIDGE,
    cloud.wire,
    String(BRIDGE_PORT),
  ])
  // The token travels as the sandbox's secret, never as an argument.
  expect(JSON.stringify(process)).not.toContain(cloud.token)
  // The path is relative: the process starts in the storage, wherever a tier mounts it.
  const elsewhere = await resolveSpec(
    {
      storage: { mountPath: '/srv', sizeGb: 1 },
      processes: [{ name: 'app', command: ['bun', 'app.ts'] }],
      postgres: onCloudflare,
    },
    find,
    findCloud,
  )
  expect(elsewhere.request.processes).toEqual([
    { name: 'app', command: afterBridge(['bun', 'app.ts']) },
    bridgeProcess(BRIDGE_FILE, cloud.wire),
  ])
})

/** A stand-in sandbox: `run` answers by command, writes are recorded, and the bridge's ready
 * marker appears once its file is written. `shell` false is an image with no sh, as a distroless
 * one; `websocket` false a Node before 22; `taken` an image with its own listener on 5432. */
function sandbox(
  runtime: string | undefined,
  {
    shell = true,
    websocket = true,
    taken = false,
    placed,
    alive = true,
  }: {
    shell?: boolean
    websocket?: boolean
    taken?: boolean
    /** A bridge already in the storage, as a create retry finds: its file's text. */
    placed?: string
    /** Whether the process its ready marker names is still the bridge. */
    alive?: boolean
  } = {},
) {
  const wrote: string[] = []
  const deleted: string[] = []
  const box = {
    run: async (command: string[]) => {
      if (command[0] === 'sh')
        return !shell
          ? { stdout: '', code: 127 }
          : { stdout: runtime ? `${runtime}\n` : '', code: runtime ? 0 : 1 }
      const script = command[2] ?? ''
      if (script.includes('process.kill'))
        return { stdout: '', code: alive ? 0 : 1 }
      if (script.includes('WebSocket'))
        return { stdout: '', code: websocket ? 0 : 1 }
      if (script.includes('connect('))
        return { stdout: '', code: taken ? 0 : 1 }
      return { stdout: '', code: 0 }
    },
    write: async (path: string) => {
      wrote.push(path)
    },
    read: async (path: string) => {
      if (placed === undefined) throw new Error('not found')
      if (path === `${BRIDGE}.ready`) return '7\n'
      if (path === BRIDGE) return placed
      throw new Error('not found')
    },
    files: {
      delete: async (path: string) => {
        deleted.push(path)
      },
      stat: async (path: string) => {
        if (placed !== undefined && path === `${BRIDGE}.ready`)
          return { size: 6 }
        if (!wrote.some((file) => `${file}.ready` === path))
          throw new Error('not found')
        return { size: 6 }
      },
    },
  }
  return { box: box as unknown as Sandbox, wrote, deleted }
}

test("the bridge is written into the storage once the image's runtime is found, and holds its port", async () => {
  const { box, wrote, deleted } = sandbox('/usr/local/bin/bun')
  await placeBridge(box, 'dev', 'oven/bun:1', BRIDGE)
  expect(wrote).toEqual([BRIDGE])
  // A ready marker left by an earlier bridge never stands for this one.
  expect(deleted).toEqual([`${BRIDGE}.ready`])
})

test('a Node without a global WebSocket is refused by name before anything is written', async () => {
  const { box, wrote } = sandbox('/usr/local/bin/node', { websocket: false })
  await expect(placeBridge(box, 'dev', 'node:18', BRIDGE)).rejects.toThrow(
    "needs a global WebSocket, and node:18's /usr/local/bin/node has none",
  )
  expect(wrote).toEqual([])
})

test("an image already listening on the bridge's port is refused before anything is written", async () => {
  const { box, wrote } = sandbox('/usr/local/bin/bun', { taken: true })
  await expect(placeBridge(box, 'dev', 'postgres:17', BRIDGE)).rejects.toThrow(
    'and something in postgres:17 already does',
  )
  expect(wrote).toEqual([])
})

test('an image with neither Bun nor Node is refused by name before anything is written', async () => {
  const { box, wrote } = sandbox(undefined)
  await expect(placeBridge(box, 'dev', 'alpine:3.22', BRIDGE)).rejects.toThrow(
    "needs Bun or Node 22 in the sandbox's image to run its bridge, and alpine:3.22 has neither",
  )
  expect(wrote).toEqual([])
})

test('an image with no sh is refused by name, before anything is written', async () => {
  const { box, wrote } = sandbox('/nodejs/bin/node', { shell: false })
  await expect(
    placeBridge(box, 'dev', 'gcr.io/distroless/nodejs22', BRIDGE),
  ).rejects.toThrow('gcr.io/distroless/nodejs22 has no sh')
  expect(wrote).toEqual([])
})

test('a create retried with its idempotency key resolves to the same password; another key, another', async () => {
  const resolve = (key?: string) =>
    resolveSpec({ postgres: onCloudflare }, find, findCloud, key).then(
      (resolved) => resolved.request.secrets?.HERMITBOX_PG_PASSWORD,
    )
  const first = await resolve('create-1')
  expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(await resolve('create-1')).toBe(first)
  expect(await resolve('create-2')).not.toBe(first)
  // Derived under the database's own token, so the key alone doesn't give it away.
  expect(first).not.toContain('create-1')
  expect(await resolve()).not.toBe(await resolve())
})

test("an egress rule that denies the database's host is refused, exactly or by wildcard", async () => {
  for (const deny of [[HOST], [`*.${HOST.split('.').slice(1).join('.')}`]])
    await expect(
      resolveSpec(
        {
          egress: { allow: ['registry.npmjs.org'], deny },
          postgres: onCloudflare,
        },
        find,
        findCloud,
      ),
    ).rejects.toThrow(`denies ${deny[0]}`)
  const other = await resolveSpec(
    {
      egress: { allow: ['registry.npmjs.org'], deny: ['example.com'] },
      postgres: onCloudflare,
    },
    find,
    findCloud,
  )
  expect(other.request.egress?.allow).toContain(HOST)
})

test('a create retry finds its bridge in place and running, and leaves it as it is', async () => {
  // Its own bridge holds 5432, which is no conflict: nothing is written and nothing refused.
  const { box, wrote, deleted } = sandbox('/usr/local/bin/bun', {
    taken: true,
    placed: bridgeSource,
  })
  await placeBridge(box, 'dev', 'oven/bun:1', BRIDGE)
  expect(wrote).toEqual([])
  expect(deleted).toEqual([])
  // A file that isn't this bridge is no such thing: the port is then someone else's.
  const other = sandbox('/usr/local/bin/bun', { taken: true, placed: 'other' })
  await expect(
    placeBridge(other.box, 'dev', 'oven/bun:1', BRIDGE),
  ).rejects.toThrow('already does')
})

test("a ready marker from an earlier run, whose bridge is gone, doesn't stand for one now", async () => {
  // After a restart another program may hold 5432; a marker alone must not pass for the bridge.
  const stale = sandbox('/usr/local/bin/bun', {
    taken: true,
    placed: bridgeSource,
    alive: false,
  })
  await expect(
    placeBridge(stale.box, 'dev', 'oven/bun:1', BRIDGE),
  ).rejects.toThrow('already does')
  expect(stale.wrote).toEqual([])
})

test('a stopped sandbox is refused before anything is made, and a failed check is said as it is', async () => {
  await expect(
    resolveSpec({ start: false, postgres: onCloudflare }, find, findCloud),
  ).rejects.toThrow("can't make it stopped (start: false)")
  const box = {
    run: async () => {
      throw new Error('the sandbox is not running')
    },
  } as unknown as Sandbox
  await expect(placeBridge(box, 'dev', 'oven/bun:1', BRIDGE)).rejects.toThrow(
    "couldn't be checked in the sandbox: the sandbox is not running",
  )
})

test("a spec's own entrypoint starts once the bridge listens; none is added where it has none", async () => {
  const withEntry = await resolveSpec(
    { entrypoint: ['bun', 'migrate.ts'], postgres: onCloudflare },
    find,
    findCloud,
  )
  const command = withEntry.request.entrypoint ?? []
  expect(command.slice(0, 2)).toEqual(['sh', '-c'])
  // 127.0.0.1:5432 listening, as the kernel lists it, then the entrypoint itself.
  expect(command[2]).toContain('0100007F:1538 00000000:0000 0A')
  expect(command.slice(-2)).toEqual(['bun', 'migrate.ts'])
  const without = await resolveSpec({ postgres: onCloudflare }, find, findCloud)
  expect(without.request.entrypoint).toBeUndefined()
  // An empty entrypoint turns the image's off: wrapping it would leave a shell that ends at once.
  const empty = await resolveSpec(
    { entrypoint: [], postgres: onCloudflare },
    find,
    findCloud,
  )
  expect(empty.request.entrypoint).toEqual([])
})

test("a snapshot's or template's processes are named in the spec, never dropped in silence", async () => {
  for (const from of [{ snapshot: 'snap-1' }, { template: 'tmpl-1' }]) {
    await expect(
      resolveSpec({ ...from, postgres: onCloudflare }, find, findCloud),
    ).rejects.toThrow(`would replace those ${Object.values(from)[0]} starts`)
    const named = await resolveSpec(
      { ...from, processes: [], postgres: onCloudflare },
      find,
      findCloud,
    )
    expect(named.request.processes?.map((p) => p.name)).toEqual([
      BRIDGE_PROCESS,
    ])
  }
})

test("a spec's own processes start once the bridge listens, and the bridge itself doesn't wait", async () => {
  const resolved = await resolveSpec(
    {
      processes: [{ name: 'web', command: ['bun', 'serve.ts'] }],
      postgres: onCloudflare,
    },
    find,
    findCloud,
  )
  const [web, bridge] = resolved.request.processes ?? []
  expect(web?.name).toBe('web')
  expect(web?.command).toEqual(afterBridge(['bun', 'serve.ts']))
  expect(bridge?.name).toBe(BRIDGE_PROCESS)
  expect(bridge?.command.join(' ')).not.toContain('/proc/net/tcp')
})

test('the entrypoint waits for a listener on 127.0.0.1, and starts anyway once the wait ends', async () => {
  const run = async (command: string[]) => {
    const started = Date.now()
    const child = Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe' })
    const [out, err] = [
      await new Response(child.stdout).text(),
      await new Response(child.stderr).text(),
    ]
    await child.exited
    return { out, err, ms: Date.now() - started }
  }
  const listener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data() {} },
  })
  try {
    const up = await run(
      afterBridge(['echo', 'ran'], listener.port, 5 * SECOND_MS),
    )
    expect(up.out).toBe('ran\n')
    expect(up.err).toBe('')
  } finally {
    listener.stop(true)
  }
  const down = await run(afterBridge(['echo', 'ran'], listener.port, 600))
  expect(down.out).toBe('ran\n')
  expect(down.err).toContain('not listening on 127.0.0.1:')
  expect(down.ms).toBeLessThan(5 * SECOND_MS)
})
