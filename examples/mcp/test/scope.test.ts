// SPDX-License-Identifier: AGPL-3.0-only
/** `scope.ts`: what of the host's API one URL's MCP server reaches, and what it is refused. */
import { expect, test } from 'bun:test'
import { Hermitbox } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { type Owned, scopedFetch } from '../src/scope.ts'

const API = 'https://host.example'
const MINE = 'aaaaaaaa-0000-0000-0000-000000000001'
const THEIRS = 'bbbbbbbb-0000-0000-0000-000000000002'

function setup(owned: Owned = { sandboxes: [MINE], snapshots: ['snap-1'] }) {
  const sent: Request[] = []
  const said: string[] = []
  let busy: string | null = null
  const view = (id: string, state = 'running') => ({
    id,
    state,
    agent: { url: `${API}/sandboxes/${id}` },
  })
  const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    sent.push(request)
    const path = new URL(request.url).pathname
    if (path === '/v1/sandboxes' && request.method === 'POST')
      return Response.json(view('cccccccc-0000-0000-0000-000000000003'), {
        status: StatusCodes.CREATED,
      })
    if (path === '/v1/sandboxes')
      return Response.json({ sandboxes: [view(MINE)] })
    if (path.endsWith('/wake'))
      return Response.json({ sandbox: view(MINE), tier: 'booted' })
    if (path.endsWith('/token'))
      return Response.json({ token: 'tok-1', url: `${API}/sandboxes/${MINE}` })
    if (path.endsWith('/snapshots'))
      return Response.json({ id: 'snap-2' }, { status: StatusCodes.CREATED })
    if (path === `/v1/sandboxes/${MINE}` && request.method === 'DELETE')
      return Response.json({ existed: true })
    if (path === `/v1/sandboxes/${MINE}`)
      return Response.json(view(MINE, 'sleeping'))
    return Response.json({ ok: true })
  }) as typeof fetch
  const fetcher = scopedFetch({
    api: API,
    owned: () => owned,
    make: {
      image: 'node:24',
      network: 'none',
      units: 1,
      ttl: 600,
      idle: 60,
      labels: { demo: 'mcp', url: 'tag-1' },
    },
    sandboxes: 2,
    hooks: {
      admit: async (kind, sandbox) => {
        said.push(`admit ${kind} ${sandbox ?? ''}`)
        return busy
      },
      made: async (id) => {
        owned.sandboxes.push(id)
        said.push(`made ${id}`)
      },
      deleted: async (id) => {
        said.push(`deleted ${id}`)
      },
      snapshotted: async (_id, snapshot) => {
        said.push(`snapshot ${snapshot}`)
      },
      woke: async (id, _ms, tier) => {
        said.push(`woke ${id} ${tier}`)
      },
    },
    send,
  })
  const client = new Hermitbox({ url: API, key: 'k', fetch: fetcher })
  return {
    client,
    fetcher,
    sent,
    said,
    owned,
    busy: (why: string | null) => {
      busy = why
    },
  }
}

test('listing asks the host for this URL’s labels only', async () => {
  const { client, sent } = setup()
  await client.sandboxes()
  const url = new URL(sent[0]?.url as string)
  expect(JSON.parse(url.searchParams.get('labels') as string)).toEqual({
    demo: 'mcp',
    url: 'tag-1',
  })
})

test('another URL’s sandbox is not found, and nothing reaches the host', async () => {
  const { client, sent } = setup()
  await expect(client.sandbox(THEIRS, { wake: false })).rejects.toThrow(
    'No sandbox with that id on this URL',
  )
  expect(sent).toHaveLength(0)
})

test('a lookup of a sleeping sandbox wakes it through the gate, and the wake is told', async () => {
  const { client, said } = setup()
  await client.sandbox(MINE)
  expect(said).toEqual([`admit wake ${MINE}`, `woke ${MINE} booted`])
})

test('a wake the host has no room for is refused with the gate’s sentence', async () => {
  const { client, busy } = setup()
  busy('call again in 12 s')
  await expect(client.sandbox(MINE)).rejects.toThrow('call again in 12 s')
})

test('a sandbox is made as the demo makes them, whatever else was asked', async () => {
  const { client, sent, said } = setup({ sandboxes: [], snapshots: [] })
  await client.sandbox({ image: 'node:24' })
  const body = (await sent[0]?.json()) as Record<string, unknown>
  expect(body).toMatchObject({
    image: 'node:24',
    network: 'none',
    units: 1,
    ttl: 600,
    idle: 60,
    labels: { demo: 'mcp', url: 'tag-1' },
  })
  expect(body.entrypoint).toBeArray()
  expect(said).toEqual([
    'admit make ',
    'made cccccccc-0000-0000-0000-000000000003',
  ])
})

test('another image, a template, the internet or more units are refused by name', async () => {
  const { client, sent } = setup({ sandboxes: [], snapshots: [] })
  await expect(client.sandbox({ image: 'alpine:3.22' })).rejects.toThrow(
    'one kind of sandbox: node:24',
  )
  await expect(
    client.sandbox({ image: 'node:24', network: 'internet' }),
  ).rejects.toThrow('no internet')
  await expect(client.sandbox({ image: 'node:24', units: 4 })).rejects.toThrow(
    '1 unit',
  )
  expect(sent).toHaveLength(0)
})

test('a fork is only from this URL’s snapshots, and counts toward its sandboxes', async () => {
  const { client, owned } = setup()
  await expect(
    client.sandbox({ snapshot: 'someone-else', idempotencyKey: 'x' }),
  ).rejects.toThrow('No snapshot with that id on this URL')
  await client.sandbox({ snapshot: 'snap-1', idempotencyKey: 'x' })
  expect(owned.sandboxes).toHaveLength(2)
  await expect(
    client.sandbox({ snapshot: 'snap-1', idempotencyKey: 'y' }),
  ).rejects.toThrow('holds 2 sandboxes at once')
})

test('network, lifetime and the project are not this URL’s to change or read', async () => {
  const { fetcher, sent } = setup()
  for (const [path, method] of [
    [`/v1/sandboxes/${MINE}/network`, 'POST'],
    [`/v1/sandboxes/${MINE}/lifetime`, 'POST'],
    [`/v1/sandboxes/${MINE}/ssh`, 'POST'],
    [`/v1/sandboxes/${MINE}/rest`, 'POST'],
    ['/v1/project', 'GET'],
    ['/v1/templates', 'GET'],
    ['/v1/webhooks', 'POST'],
  ] as const) {
    const answer = await fetcher(`${API}${path}`, {
      method,
      body: method === 'POST' ? '{}' : undefined,
    })
    expect(answer.status).toBe(StatusCodes.FORBIDDEN)
  }
  const elsewhere = await fetcher('https://elsewhere.example/v1/sandboxes')
  expect(elsewhere.status).toBe(StatusCodes.FORBIDDEN)
  expect(sent).toHaveLength(0)
})

test('the sandbox’s agent is reached only with a token this client was given', async () => {
  const { fetcher, sent } = setup()
  const without = await fetcher(
    `${API}/sandboxes/${MINE}/_hermitbox/files/list`,
    {
      headers: { authorization: 'Bearer forged' },
    },
  )
  expect(without.status).toBe(StatusCodes.NOT_FOUND)
  await fetcher(`${API}/v1/sandboxes/${MINE}/token`, {
    method: 'POST',
    body: '{}',
  })
  const other = await fetcher(`${API}/sandboxes/${THEIRS}/x`, {
    headers: { authorization: 'Bearer tok-1' },
  })
  expect(other.status).toBe(StatusCodes.NOT_FOUND)
  const mine = await fetcher(`${API}/sandboxes/${MINE}/x`, {
    headers: { authorization: 'Bearer tok-1' },
  })
  expect(mine.ok).toBe(true)
  expect(sent.map((request) => new URL(request.url).pathname)).toEqual([
    `/v1/sandboxes/${MINE}/token`,
    `/sandboxes/${MINE}/x`,
  ])
})

test('snapshots and deletions are told to the URL', async () => {
  const { fetcher, said } = setup()
  await fetcher(`${API}/v1/sandboxes/${MINE}/snapshots`, {
    method: 'POST',
    body: '{}',
  })
  await fetcher(`${API}/v1/sandboxes/${MINE}`, { method: 'DELETE' })
  expect(said).toEqual(['snapshot snap-2', `deleted ${MINE}`])
})
