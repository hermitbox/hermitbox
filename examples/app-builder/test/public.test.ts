// SPDX-License-Identifier: Apache-2.0
/** The limits that open the app builder to anyone: reading them, the per-address allowance, the
 * lifetime, Turnstile's answer, a pasted key, and the server refusing what they don't allow. */
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Hermitbox } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { Builder, type Project } from '../project.ts'
import {
  Allowance,
  clientAddress,
  expiry,
  limits,
  minutesLeft,
  verifyTurnstile,
  visitorAgent,
} from '../public.ts'
import { startAppBuilder } from '../serve.ts'

/**
 * A port nothing holds, from the kernel: the public URL has to name the port before the server
 * binds it, so the test cannot pass 0, and a port picked at random can already be in use.
 */
function freePort() {
  const probe = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(),
  })
  const port = probe.port
  probe.stop(true)
  if (port === undefined) throw new Error('The kernel gave no port')
  return port
}

test('nothing is limited unless the environment says so', () => {
  expect(limits({})).toEqual({
    turnstile: undefined,
    clientIpHeader: undefined,
    maxProjects: undefined,
    perAddress: undefined,
    lifetimeMinutes: undefined,
    units: undefined,
    egress: undefined,
    minFreeBytes: undefined,
    visitorKeys: false,
    push: true,
  })
  const open = limits({
    APP_BUILDER_TURNSTILE_SITE_KEY: 'site',
    APP_BUILDER_TURNSTILE_SECRET: 'secret',
    APP_BUILDER_MAX_PROJECTS: '3',
    APP_BUILDER_EGRESS: 'registry.npmjs.org, api.anthropic.com',
    APP_BUILDER_CLIENT_IP_HEADER: 'CF-Connecting-IP',
  })
  expect(open.egress).toEqual(['registry.npmjs.org', 'api.anthropic.com'])
  expect(open.clientIpHeader).toBe('cf-connecting-ip')
  expect(open.visitorKeys).toBe(true)
  expect(open.push).toBe(false)
  expect(() => limits({ APP_BUILDER_TURNSTILE_SITE_KEY: 'site' })).toThrow(
    'APP_BUILDER_TURNSTILE_SECRET',
  )
  expect(() => limits({ APP_BUILDER_MAX_PROJECTS: '0' })).toThrow('above 0')
})

test('an address makes only its allowance of apps an hour', () => {
  const allowance = new Allowance(2)
  const now = new Date('2026-12-05T10:00:00Z')
  expect(allowance.take('a', now)).toBe(true)
  expect(allowance.take('a', now)).toBe(true)
  expect(allowance.take('a', now)).toBe(false)
  expect(allowance.take('b', now)).toBe(true)
  const later = new Date(now)
  later.setHours(later.getHours() + 1)
  later.setSeconds(later.getSeconds() + 1)
  expect(allowance.take('a', later)).toBe(true)
})

test("an app's lifetime counts from when it was made", () => {
  const made = '2026-12-05T10:00:00.000Z'
  expect(expiry(made, 15).toISOString()).toBe('2026-12-05T10:15:00.000Z')
  expect(minutesLeft(made, 15, new Date(made))).toBe(15)
  expect(minutesLeft(made, 15, new Date('2026-12-05T10:10:30Z'))).toBe(5)
  expect(minutesLeft(made, 15, new Date('2026-12-05T11:00:00Z'))).toBe(1)
})

test("the visitor's address is the proxy's header only when one is named", () => {
  const request = new Request('http://builder/', {
    headers: { 'cf-connecting-ip': '203.0.113.9' },
  })
  expect(clientAddress(request, 'cf-connecting-ip', '127.0.0.1')).toBe(
    '203.0.113.9',
  )
  expect(clientAddress(request, undefined, '127.0.0.1')).toBe('127.0.0.1')
})

test('Turnstile passes only a token Cloudflare accepts', async () => {
  const seen: FormData[] = []
  const cloudflare = (success: boolean) =>
    (async (_url: unknown, init?: RequestInit) => {
      seen.push(init?.body as FormData)
      return Response.json({ success })
    }) as unknown as typeof fetch
  expect(
    await verifyTurnstile('s', 'token', '198.51.100.1', cloudflare(true)),
  ).toBe(true)
  expect(seen[0]?.get('remoteip')).toBe('198.51.100.1')
  expect(
    await verifyTurnstile('s', 'token', 'unknown', cloudflare(false)),
  ).toBe(false)
  expect(await verifyTurnstile('s', '', 'unknown', cloudflare(true))).toBe(
    false,
  )
})

test("a pasted key chooses its provider's agent and goes in its variable", () => {
  expect(visitorAgent('sk-ant-api03-x')).toEqual({
    agent: 'claude',
    keys: { ANTHROPIC_API_KEY: 'sk-ant-api03-x' },
  })
  expect(visitorAgent('sk-ant-oat01-x')?.keys).toEqual({
    CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x',
  })
  expect(visitorAgent('sk-proj-x')?.agent).toBe('codex')
  expect(visitorAgent('hunter2')).toBeUndefined()
})

test('open to anyone, the server refuses a visitor Turnstile failed, past the cap, and over the allowance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-builder-public-'))
  let made = 0
  const box = { id: 'box', previewUrl: 'https://preview' }
  const hb = {
    sandbox: async () => {
      made++
      return box
    },
    sandboxes: async () => [],
  } as unknown as Hermitbox
  const port = freePort()
  const builder = startAppBuilder({
    hb,
    agent: 'scripted',
    statePath: join(dir, 'projects.json'),
    port,
    env: {
      APP_BUILDER_PUBLIC_URL: `http://127.0.0.1:${port}/`,
      APP_BUILDER_HOSTNAME: '127.0.0.1',
      APP_BUILDER_TURNSTILE_SITE_KEY: 'site',
      APP_BUILDER_TURNSTILE_SECRET: 'secret',
      APP_BUILDER_MAX_PROJECTS: '2',
      APP_BUILDER_PER_IP: '1',
      APP_BUILDER_CLIENT_IP_HEADER: 'cf-connecting-ip',
    },
    verify: async (_secret, token) => token === 'good',
  })
  try {
    const at = builder.url
    const create = (turnstile: string, ip: string) =>
      fetch(`${at}api/projects`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': ip,
        },
        body: JSON.stringify({ owner: 'me #1', name: 'App', turnstile }),
      })
    expect((await create('bad', '192.0.2.1')).status).toBe(
      StatusCodes.FORBIDDEN,
    )
    expect((await create('good', '192.0.2.1')).status).toBe(StatusCodes.CREATED)
    expect((await create('good', '192.0.2.1')).status).toBe(
      StatusCodes.TOO_MANY_REQUESTS,
    )
    expect((await create('good', '192.0.2.2')).status).toBe(StatusCodes.CREATED)
    expect((await create('good', '192.0.2.3')).status).toBe(
      StatusCodes.SERVICE_UNAVAILABLE,
    )
    expect(made).toBe(2)
    const config = await (await fetch(`${at}api/config`)).json()
    expect(config).toMatchObject({
      turnstile: 'site',
      visitorKeys: true,
      push: false,
    })
    // No other page may frame the builder, so none can lay a decoy over it.
    const opened = await fetch(at)
    expect(opened.headers.get('content-security-policy')).toBe(
      "frame-ancestors 'none'",
    )
    expect(opened.headers.get('x-frame-options')).toBe('DENY')
  } finally {
    builder.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apps being made count against the cap, so concurrent requests cannot pass it together', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-builder-cap-'))
  let made = 0
  const hb = {
    sandbox: async () => {
      made++
      await Bun.sleep(50)
      return { id: `box-${made}`, previewUrl: 'https://preview' }
    },
    sandboxes: async () => [],
  } as unknown as Hermitbox
  const port = freePort()
  const builder = startAppBuilder({
    hb,
    agent: 'scripted',
    statePath: join(dir, 'projects.json'),
    port,
    env: {
      APP_BUILDER_PUBLIC_URL: `http://127.0.0.1:${port}/`,
      APP_BUILDER_HOSTNAME: '127.0.0.1',
      APP_BUILDER_TURNSTILE_SITE_KEY: 'site',
      APP_BUILDER_TURNSTILE_SECRET: 'secret',
      APP_BUILDER_MAX_PROJECTS: '1',
      APP_BUILDER_LIFETIME_MINUTES: '15',
    },
    verify: async () => true,
  })
  try {
    const statuses = await Promise.all(
      [1, 2, 3].map(async () => {
        const response = await fetch(`${builder.url}api/projects`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ owner: 'me #1', name: 'App', turnstile: 't' }),
        })
        return response.status
      }),
    )
    expect(statuses.sort()).toEqual([
      StatusCodes.CREATED,
      StatusCodes.SERVICE_UNAVAILABLE,
      StatusCodes.SERVICE_UNAVAILABLE,
    ])
    expect(made).toBe(1)
  } finally {
    builder.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a fork lives as long as the app whose snapshots it starts from', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-builder-fork-'))
  try {
    const snapshot = {
      id: 'snap',
      fork: async () => ({ id: 'fork-box', previewUrl: 'https://p' }),
    }
    const hb = {
      sandbox: async () => ({ snapshots: async () => [snapshot] }),
    } as unknown as Hermitbox
    const builder = new Builder(
      hb,
      'scripted',
      {},
      join(dir, 'projects.json'),
      '5m',
      { lifetimeMinutes: 15 },
    )
    builder.store.put('p', {
      id: 'p',
      owner: 'me',
      name: 'App',
      sandbox: 'first',
      versions: [
        { n: 1, snapshot: 'snap', sandbox: 'first', prompt: 'x', at: '' },
      ],
      agentIn: ['scripted@first'],
      required: [],
      createdAt: '2026-12-05T10:00:00.000Z',
    } as Project)
    const fork = await builder.fork('p', 1)
    expect(fork.createdAt).toBe('2026-12-05T10:00:00.000Z')
    expect(fork.agentIn).toContain('scripted@fork-box')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a sweep leaves a sandbox whose app was saved while it waited', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-builder-sweep-'))
  try {
    const deleted: string[] = []
    const box = (id: string, owner: string) => ({
      toJSON: () => ({ labels: { 'app-builder.project': owner } }),
      snapshots: async () => [],
      delete: async () => {
        deleted.push(id)
      },
    })
    let builder: Builder | undefined
    const hb = {
      sandboxes: async () => {
        // An app is saved while the sweep waits for the list.
        builder?.store.put('new', {
          id: 'new',
          createdAt: new Date().toISOString(),
        } as Project)
        return [box('new-box', 'new'), box('old-box', 'gone')]
      },
    } as unknown as Hermitbox
    builder = new Builder(
      hb,
      'scripted',
      {},
      join(dir, 'projects.json'),
      '5m',
      { lifetimeMinutes: 15 },
    )
    await builder.sweep()
    expect(deleted).toEqual(['old-box'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a builder's sweep leaves sandboxes with another builder's label alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-builder-label-'))
  try {
    const deleted: string[] = []
    const box = (id: string, labels: Record<string, string>) => ({
      toJSON: () => ({ labels }),
      snapshots: async () => [],
      delete: async () => {
        deleted.push(id)
      },
    })
    const hb = {
      sandboxes: async () => [
        box('theirs', { 'app-builder.project': 'gone' }),
        box('mine', { 'app-builder.test.project': 'gone' }),
      ],
    } as unknown as Hermitbox
    const builder = new Builder(hb, 'scripted', {}, join(dir, 'p.json'), '5m', {
      lifetimeMinutes: 15,
      label: 'app-builder.test.project',
    })
    await builder.sweep()
    expect(deleted).toEqual(['mine'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('past the cap, the refusal says when the next place frees', () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-builder-free-'))
  try {
    const builder = new Builder(
      {} as Hermitbox,
      'scripted',
      {},
      join(dir, 'p.json'),
      '5m',
      { lifetimeMinutes: 15 },
    )
    const now = new Date('2026-12-06T10:00:00.000Z')
    builder.store.put('a', {
      id: 'a',
      createdAt: '2026-12-06T09:50:00.000Z',
    } as Project)
    builder.store.put('b', {
      id: 'b',
      createdAt: '2026-12-06T09:55:00.000Z',
    } as Project)
    expect(builder.nextFree(now)).toBe(5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the page names its scripts and styles by content, so no cache serves an old one', async () => {
  const { page } = await import('../serve.ts')
  const html = await page('https://builder.example/')
  expect(html).toMatch(/"app\.js\?v=[0-9a-f]{12}"/)
  expect(html).toMatch(/"console\.css\?v=[0-9a-f]{12}"/)
  expect(html).toMatch(/"builder\.css\?v=[0-9a-f]{12}"/)
  expect(html).toContain('content="https://builder.example/og.png"')
})
