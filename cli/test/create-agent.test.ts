// SPDX-License-Identifier: AGPL-3.0-only
/** The CLI starts an agent from a warm sandbox template and leaves the session reconnectable. */
import { expect, test } from 'bun:test'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatusCodes } from 'http-status-codes'

async function create(args: readonly string[], url: string, cache?: string) {
  const child = Bun.spawn(
    [process.execPath, 'cli/src/main.ts', 'create', ...args],
    {
      env: {
        ...process.env,
        XDG_CACHE_HOME: cache,
        HERMITBOX_API_URL: url,
        HERMITBOX_API_KEY: 'fixture',
        MODEL_KEY: 'process-only-fixture',
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr }
}

const withKey = {
  args: ['codex', '--env', 'MODEL_KEY'],
  tier: 'gvisor',
  env: { MODEL_KEY: 'process-only-fixture' },
}
test.each([
  { args: ['codex'], tier: 'vm', env: {}, cacheState: 'warm' },
  { ...withKey, cacheState: 'warm' },
  { ...withKey, cacheState: 'unavailable' },
  { ...withKey, cacheState: 'busy' },
  { ...withKey, cacheState: 'write-failed' },
  { ...withKey, cacheState: 'quota-full' },
  { ...withKey, cacheState: 'snapshot-unsupported' },
  { ...withKey, cacheState: 'snapshot-disk-full' },
])(
  'create uses the $tier tier with a $cacheState recipe cache',
  async ({ args, tier, env, cacheState }) => {
    const id = crypto.randomUUID(),
      builder = crypto.randomUUID(),
      snapshot = crypto.randomUUID()
    const cache = mkdtempSync(join(tmpdir(), 'hermitbox-agent-cache-'))
    const cacheHome =
      cacheState === 'unavailable' ? join(cache, 'ordinary-file') : cache
    if (cacheState === 'unavailable') writeFileSync(cacheHome, '')
    const bothStarted = Promise.withResolvers<void>()
    let cacheMoved = false
    let restarting = false
    const buildCommands: Record<string, unknown>[] = []
    const requests: string[] = []
    const starts: Record<string, unknown>[] = []
    const creates: Record<string, unknown>[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request, listener) {
        const path = new URL(request.url).pathname
        requests.push(`${request.method} ${path}`)
        if (path === '/v1/project') return Response.json({ id: 'project' })
        if (path === '/v1/sandboxes' && request.method === 'POST') {
          const body = await request.json()
          creates.push(body)
          if (cacheState === 'busy' && body.image) {
            if (creates.filter((creation) => creation.image).length === 2)
              bothStarted.resolve()
            await bothStarted.promise
          }
          return Response.json({
            id: body.image ? builder : id,
            state: 'running',
            isolation: body.isolation,
          })
        }
        if (
          path === `/v1/sandboxes/${builder}/snapshots` &&
          request.method === 'POST'
        ) {
          // Capture restarts the original sandbox, including after the node refuses a disk reservation.
          if (cacheState === 'warm' || cacheState === 'snapshot-disk-full')
            restarting = true
          if (cacheState === 'snapshot-disk-full')
            return Response.json(
              {
                error: {
                  code: 'insufficient_disk',
                  message: 'Node refused the operation',
                },
              },
              { status: StatusCodes.SERVICE_UNAVAILABLE },
            )
          if (cacheState === 'snapshot-unsupported')
            return Response.json(
              {
                error: {
                  code: 'unsupported',
                  message: 'Node refused the operation',
                },
              },
              { status: StatusCodes.NOT_IMPLEMENTED },
            )
          if (cacheState === 'quota-full')
            return Response.json(
              {
                error: {
                  code: 'limit_exceeded',
                  message: 'Project limit maxSnapshots exceeded',
                  details: { name: 'maxSnapshots', limit: 0, current: 0 },
                },
              },
              { status: StatusCodes.FORBIDDEN },
            )
          if (cacheState === 'write-failed' && !cacheMoved) {
            cacheMoved = true
            // The client's cache directory can disappear while the remote build runs.
            const directory = join(cacheHome, 'hermitbox', 'coding-agents')
            renameSync(directory, join(cacheHome, 'moved-receipts'))
            writeFileSync(directory, '')
          }
          return Response.json({ id: snapshot })
        }
        if (
          path === `/v1/sandboxes/${builder}/snapshots/${snapshot}` &&
          request.method === 'DELETE'
        )
          return Response.json({ existed: true })
        if (path === `/v1/sandboxes/${builder}` && request.method === 'DELETE')
          return Response.json({ existed: true })
        if (path === `/v1/sandboxes/${builder}/stop`)
          return Response.json({
            sandbox: { id: builder, isolation: tier, state: 'stopped' },
          })
        if (path.startsWith('/v1/templates/') && path.endsWith('/versions')) {
          const version = await request.json()
          return Response.json({
            id: 'template',
            version: 1,
            name: version.plan.name,
            snapshot: version.snapshot,
          })
        }
        if (path === `/v1/sandboxes/${builder}` && request.method === 'GET')
          return Response.json({
            id: builder,
            isolation: tier,
            state: 'running',
          })
        if (
          path === `/v1/sandboxes/${id}/token` ||
          path === `/v1/sandboxes/${builder}/token`
        ) {
          if (path === `/v1/sandboxes/${builder}/token`) restarting = false
          return Response.json({
            token: 'session',
            url: listener.url.href,
            expiresAt: Number.MAX_SAFE_INTEGER,
          })
        }
        if (path === '/_hermitbox/processes' && request.method === 'POST') {
          const command = await request.json()
          if (command.pty && restarting)
            return Response.json(
              {
                error: { code: 'not_running', message: 'Agent is restarting' },
              },
              { status: StatusCodes.BAD_GATEWAY },
            )
          if (!command.pty) {
            buildCommands.push(command)
            return Response.json({ id: 'build', pid: 122 })
          }
          starts.push(command)
          return Response.json({ id: 'agent', pid: 123 })
        }
        if (path === '/_hermitbox/processes/build/output')
          return new Response(
            `${JSON.stringify({ type: 'exit', result: { code: 0 } })}\n`,
          )
        if (
          path === '/_hermitbox/processes/agent/ws' &&
          listener.upgrade(request, {
            headers: { 'sec-websocket-protocol': 'hermitbox' },
          })
        )
          return
        return new Response(null, { status: StatusCodes.NOT_FOUND })
      },
      websocket: {
        open(socket) {
          socket.send(
            JSON.stringify({
              type: 'output',
              stream: 'stdout',
              bytes: btoa('agent terminal ready\n'),
            }),
          )
          socket.send(
            JSON.stringify({
              type: 'exit',
              result: {
                code: 23,
                timedOut: false,
                killed: false,
                stdoutTruncated: false,
                stderrTruncated: false,
              },
            }),
          )
          socket.close()
        },
        message() {},
      },
    })
    try {
      const launch = () => create(args, server.url.href, cacheHome)
      const sessions: [
        Awaited<ReturnType<typeof launch>>,
        Awaited<ReturnType<typeof launch>>,
      ] =
        cacheState === 'busy'
          ? await Promise.all([launch(), launch()])
          : [await launch(), await launch()]
      for (const session of sessions)
        expect({ code: session.code, stderr: session.stderr }).toMatchObject({
          code: 23,
        })
      const { stdout, stderr } = sessions[1]
      const warm = cacheState === 'warm'
      const captured =
        cacheState === 'unavailable'
          ? 0
          : [
                'quota-full',
                'snapshot-unsupported',
                'snapshot-disk-full',
              ].includes(cacheState)
            ? 2
            : 1
      expect(
        requests.filter((request) => request.includes('/versions')),
      ).toHaveLength(0)
      expect(
        requests.filter(
          (request) => request === `POST /v1/sandboxes/${builder}/snapshots`,
        ),
      ).toHaveLength(captured)
      expect(
        requests.filter(
          (request) =>
            request === `DELETE /v1/sandboxes/${builder}/snapshots/${snapshot}`,
        ),
      ).toHaveLength(cacheState === 'write-failed' ? 1 : 0)
      // Both sandbox IDs belong to launched sessions. Only a warm client clones a prepared snapshot.
      expect(creates).toHaveLength(2)
      expect(creates[0]).toMatchObject({
        isolation: tier,
        image: expect.stringContaining('@sha256:'),
        idle: expect.any(Number),
      })
      expect(creates[1]).toMatchObject({
        isolation: tier,
        ...(warm
          ? { snapshot }
          : { image: expect.stringContaining('@sha256:') }),
        idle: expect.any(Number),
      })
      expect(buildCommands).toHaveLength(warm ? 2 : 4)
      expect(JSON.stringify(buildCommands)).not.toContain(
        'process-only-fixture',
      )
      expect(creates[0]?.autoDelete).not.toBe(true)
      expect(JSON.stringify(creates)).not.toContain('process-only-fixture')
      expect(starts).toHaveLength(2)
      expect(starts[0]).toMatchObject({ pty: true, stdin: true, env })
      expect(JSON.stringify(starts[0]?.command)).not.toContain(
        'process-only-fixture',
      )
      expect(stdout + stderr).not.toContain('process-only-fixture')
      expect(stdout).toContain('agent terminal ready')
      expect(stderr).toContain(tier)
      expect(stderr).toContain(`hermitbox sandbox stop ${warm ? id : builder}`)
      expect(
        requests.some(
          (request) => request === `DELETE /v1/sandboxes/${builder}`,
        ),
      ).toBe(false)
    } finally {
      server.stop(true)
      rmSync(cache, { recursive: true, force: true })
    }
  },
)

test('create refuses inline secret values without echoing them', async () => {
  const { code, stdout, stderr } = await create(
    ['codex', '--env', 'MODEL_KEY=private-fixture'],
    'http://127.0.0.1:1',
  )
  expect(code).toBe(1)
  expect(stderr).toContain('--env')
  expect(stdout + stderr).not.toContain('private-fixture')
})

test('a fresh client builds its pinned recipe before launching a session with forwarded values', async () => {
  const sources: Record<string, unknown>[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/project')
        return Response.json({ id: 'project' })
      if (
        request.method === 'POST' &&
        new URL(request.url).pathname === '/v1/sandboxes'
      )
        sources.push(await request.json())
      return Response.json(
        {
          error: {
            code: 'fixture_refusal',
            message: 'Stop before installing the recipe',
          },
        },
        { status: StatusCodes.BAD_REQUEST },
      )
    },
  })
  try {
    const result = await create(
      ['codex', '--env', 'MODEL_KEY'],
      server.url.href,
    )
    expect(result.code).toBe(1)
    expect(sources).toHaveLength(1)
    expect(sources[0]).toMatchObject({
      isolation: 'gvisor',
      image: expect.stringContaining('@sha256:'),
    })
    expect(sources[0]).not.toHaveProperty('template')
    expect(JSON.stringify(sources)).not.toContain('process-only-fixture')
  } finally {
    server.stop(true)
  }
})

test.each([
  { agent: 'kilo', resources: { memoryMb: 1024, allowUnenforcedMemory: true } },
  { agent: 'codex', resources: undefined },
])(
  '$agent asks for the memory its terminal needs',
  async ({ agent, resources }) => {
    const sources: Record<string, unknown>[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === '/v1/project')
          return Response.json({ id: 'project' })
        if (
          request.method === 'POST' &&
          new URL(request.url).pathname === '/v1/sandboxes'
        )
          sources.push(await request.json())
        return Response.json(
          {
            error: {
              code: 'fixture_refusal',
              message: 'Stop before installing the recipe',
            },
          },
          { status: StatusCodes.BAD_REQUEST },
        )
      },
    })
    try {
      expect((await create([agent], server.url.href)).code).toBe(1)
      expect(sources).toHaveLength(1)
      // Kilo is killed before its prompt under the 512 MiB default; the others keep the default size.
      expect(sources[0]?.resources).toEqual(resources)
    } finally {
      server.stop(true)
    }
  },
)

test('a tier that refuses the agent leaves no sandbox behind before the next tier', async () => {
  const creates: {
    id: string
    isolation: string
    labels: Record<string, string>
  }[] = []
  const lookups: Record<string, string>[] = []
  const deleted: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/v1/project')
        return Response.json({ id: 'project' })
      if (url.pathname === '/v1/sandboxes' && request.method === 'POST') {
        const body = await request.json()
        const id = crypto.randomUUID()
        creates.push({ id, isolation: body.isolation, labels: body.labels })
        // Control records the refused creation as failed before it answers.
        if (body.isolation === 'vm')
          return Response.json(
            {
              error: {
                code: 'no_room',
                message: 'No node can serve the vm tier for this request',
              },
            },
            { status: StatusCodes.SERVICE_UNAVAILABLE },
          )
        return Response.json(
          {
            error: {
              code: 'fixture_refusal',
              message: 'Stop before installing the recipe',
            },
          },
          { status: StatusCodes.BAD_REQUEST },
        )
      }
      if (url.pathname === '/v1/sandboxes' && request.method === 'GET') {
        const labels = JSON.parse(url.searchParams.get('labels') ?? '{}')
        lookups.push(labels)
        const matching = creates.filter((box) =>
          Object.entries(labels).every(
            ([key, value]) => box.labels[key] === value,
          ),
        )
        return Response.json({
          sandboxes: matching.map((box) => ({
            id: box.id,
            isolation: box.isolation,
            state: 'failed',
          })),
        })
      }
      if (
        request.method === 'DELETE' &&
        url.pathname.startsWith('/v1/sandboxes/')
      ) {
        deleted.push(url.pathname.slice('/v1/sandboxes/'.length))
        return Response.json({ existed: true })
      }
      return new Response(null, { status: StatusCodes.NOT_FOUND })
    },
  })
  try {
    const result = await create(['codex'], server.url.href)
    expect(result.code).toBe(1)
    expect(creates.map((box) => box.isolation)).toEqual(['vm', 'gvisor'])
    const [refused, next] = creates
    if (!refused || !next) throw new Error('Missing creation attempts')
    expect(refused.labels['hermitbox.coding-agent']).toBe('codex')
    expect(next.labels['hermitbox.coding-agent.attempt']).not.toBe(
      refused.labels['hermitbox.coding-agent.attempt'],
    )
    // Only the refused attempt is looked up and removed; other agent sandboxes share the agent label.
    expect(lookups).toEqual([
      {
        'hermitbox.coding-agent.attempt':
          refused.labels['hermitbox.coding-agent.attempt'],
      },
    ])
    expect(deleted).toEqual([refused.id])
  } finally {
    server.stop(true)
  }
})
