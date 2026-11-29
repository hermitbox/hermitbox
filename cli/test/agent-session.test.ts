// SPDX-License-Identifier: AGPL-3.0-only
/** Verify attachment failures, idle sandboxes, host image policy, and recipe cache rotation. */
import { expect, test } from 'bun:test'
import { readFileSync, statSync } from 'node:fs'
import { posix } from 'node:path'
import { StatusCodes } from 'http-status-codes'
import {
  agentRecipe,
  agents,
  agentTemplate,
} from '../src/coding-agent-catalog.ts'
import { defaultAllowedImages } from '../src/up-images.ts'

async function connect(
  opts: { state?: string; agent?: boolean; tier?: string; args?: string[] },
  expectedExit = 1,
) {
  let state = opts.state ?? 'running'
  const calls: string[] = []
  const id = crypto.randomUUID()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, listener) {
      const path = new URL(request.url).pathname
      calls.push(path)
      if (path === `/v1/sandboxes/${id}`)
        return Response.json({
          id,
          state,
          isolation: opts.tier ?? 'process',
          labels:
            opts.agent === false ? {} : { 'hermitbox.coding-agent': 'codex' },
        })
      if (path === `/v1/sandboxes/${id}/wake` && request.method === 'POST') {
        state = 'running'
        return Response.json({
          sandbox: { id, isolation: opts.tier ?? 'process', state },
        })
      }
      if (path.endsWith('/token') && state === 'running')
        return Response.json({
          token: 'fixture',
          expiresAt: Number.MAX_SAFE_INTEGER,
          url: listener.url.href,
        })
      if (path === '/_hermitbox/processes' && request.method === 'GET')
        return Response.json({ processes: [] })
      if (path === '/_hermitbox/processes' && request.method === 'POST')
        return Response.json({ id: 'resumed-agent', pid: 123 })
      if (
        path === '/_hermitbox/processes/resumed-agent/ws' &&
        listener.upgrade(request, {
          headers: { 'sec-websocket-protocol': 'hermitbox' },
        })
      )
        return
      return Response.json(
        { error: { code: 'unexpected_call', message: 'Unexpected request' } },
        { status: StatusCodes.BAD_REQUEST },
      )
    },
    websocket: {
      open(socket) {
        socket.send(JSON.stringify({ type: 'exit', result: { code: 0 } }))
        socket.close()
      },
      message() {},
    },
  })
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        'cli/src/main.ts',
        'connect',
        id,
        ...(opts.args ?? []),
      ],
      {
        env: {
          ...process.env,
          HERMITBOX_API_URL: server.url.href,
          HERMITBOX_API_KEY: 'fixture',
          MODEL_KEY: 'sensitive-fixture',
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const stderr = await new Response(child.stderr).text()
    expect({ code: await child.exited, stderr }).toMatchObject({
      code: expectedExit,
    })
    expect(stderr).not.toContain('sensitive-fixture')
    return { calls, stderr }
  } finally {
    server.stop(true)
  }
}

test('connect validates a sleeping sandbox before waking it', async () => {
  const { calls, stderr } = await connect({ state: 'sleeping', agent: false })
  expect(calls.some((p) => p.endsWith('/wake'))).toBe(false)
  expect(stderr).toMatch(/no coding agent/i)
})

test.each(['stopped', 'sleeping', 'resting'])(
  'connect wakes a %s agent sandbox before starting its terminal',
  async (state) => {
    const { calls } = await connect({ state }, 0)
    const wake = calls.findIndex((p) => p.endsWith('/wake'))
    expect(wake).toBeGreaterThan(0)
    expect(calls.findIndex((p) => p.endsWith('/token'))).toBeGreaterThan(wake)
    expect(calls).toContain('/_hermitbox/processes/resumed-agent/ws')
  },
)

test('reattaching an absent process does not launch another', async () => {
  const { calls, stderr } = await connect({
    args: ['--process', 'old-session'],
  })
  expect(calls.filter((p) => p === '/_hermitbox/processes')).toHaveLength(1)
  expect(stderr).toMatch(/no longer running|not running/i)
})

test('reattaching with new environment values fails before contacting the sandbox', async () => {
  const { calls, stderr } = await connect({
    args: ['--process', 'old-session', '--env', 'MODEL_KEY'],
  })
  expect(calls).toHaveLength(0)
  expect(stderr).toMatch(/--env/)
})

test.each(['process', 'vm'])(
  'connect keeps fresh credentials out of an existing %s sandbox',
  async (tier) => {
    const { calls, stderr } = await connect({
      tier,
      args: ['--env', 'MODEL_KEY'],
    })
    expect(calls).toHaveLength(0)
    expect(stderr).toContain('hermitbox create')
  },
)

test.each([
  { name: 'cline', source: 'npm', spec: 'cline@3.0.75', bin: 'cline' },
  { name: 'kilo', source: 'npm', spec: '@kilocode/cli@7.8.32', bin: 'kilo' },
  {
    name: 'auggie',
    source: 'npm',
    spec: '@augmentcode/auggie@1.2.3',
    bin: 'auggie',
  },
  { name: 'droid', source: 'npm', spec: '@factory/cli@1.20.0', bin: 'droid' },
  {
    name: 'continue',
    source: 'npm',
    spec: '@continuedev/cli@1.5.47',
    bin: 'cn',
  },
  {
    name: 'openhands',
    source: 'pip',
    spec: 'openhands==1.16.0',
    bin: 'openhands',
  },
  { name: 'crush', source: 'crush', spec: 'v0.102.0', bin: 'crush' },
  {
    name: 'cursor',
    source: 'cursor',
    spec: '2026.11.22-e9042b2',
    bin: 'cursor-agent',
  },
])(
  'create lists $name and installs its pinned upstream executable',
  async ({ name, source, spec, bin }) => {
    const cli = Bun.spawn(
      [process.execPath, 'cli/src/main.ts', 'create', '--list'],
      { stdout: 'pipe' },
    )
    const choices = (await new Response(cli.stdout).text())
      .trim()
      .split('\n')
      .at(-1)
      ?.split(', ')
    expect(await cli.exited).toBe(0)
    expect(choices).toContain(name)
    const recipe = agentRecipe(name)
    expect(recipe).toMatchObject({ source, spec, bin })
    for (const tier of ['process', 'container'] as const) {
      const plan = agentTemplate(recipe, tier)
      expect(plan.run?.join('\n')).toContain(spec)
      expect(plan.ready).toContain(`/bin/${bin}`)
    }
  },
)

test('the OpenHands runtime installs the auth library its console imports', () => {
  expect(
    agentTemplate(agentRecipe('openhands'), 'container').run?.join('\n'),
  ).toContain('Authlib==1.9.10')
})

test('fresh server image defaults admit exact agent base digests with and without VM support', () => {
  for (const recipe of agents.values())
    for (const vm of [true, false]) {
      const image = agentTemplate(recipe, 'container').from
      expect(image).toBeDefined()
      expect(defaultAllowedImages(vm)).toContain(image as string)
    }
})

test('changing the pinned base creates a different warm template identity', () => {
  const recipe = agentRecipe('codex'),
    original = agentTemplate(recipe, 'container')
  const other = Reflect.apply(agentTemplate, undefined, [
    recipe,
    'container',
    `example.invalid/runtime@sha256:${'0'.repeat(64)}`,
  ])
  expect(other.name).not.toBe(original.name)
})

test('the release build stages the coding agent image and portable runtime manifests', () => {
  const dockerfile = readFileSync(
    new URL('../../Dockerfile', import.meta.url),
    'utf8',
  )
  const stage = dockerfile
    .split(/^FROM .* AS javascript$/m)[1]
    ?.split(/^RUN bun install/m)[0]
  if (!stage) throw new Error('Missing release JavaScript build stage')
  const copies = [...stage.matchAll(/^COPY (.+)$/gm)].flatMap(([, args]) => {
    const inputs = (args ?? '').trim().split(/\s+/)
    const destination = inputs.pop()
    if (!destination) throw new Error('Missing COPY destination')
    // A wildcard source copies each file it matches into the destination directory.
    const sources = inputs.flatMap((input) =>
      input.includes('*')
        ? [
            ...new Bun.Glob(input).scanSync(
              new URL('../../', import.meta.url).pathname,
            ),
          ]
        : [input],
    )
    return sources.map((source) => ({
      source,
      target:
        destination.endsWith('/') &&
        statSync(new URL(`../../${source}`, import.meta.url)).isFile()
          ? posix.join(destination, posix.basename(source))
          : destination,
    }))
  })
  const manifests = [
    'templates/coding-agents/images.json',
    'templates/process-tools/artifacts.json',
    'templates/process-tools/artifacts-aarch64.json',
  ]
  expect(
    manifests.filter(
      (manifest) =>
        !copies.some(({ source, target }) => {
          const suffix = posix.relative(target, manifest)
          return (
            !suffix.startsWith('..') && posix.join(source, suffix) === manifest
          )
        }),
    ),
  ).toEqual([])
})
