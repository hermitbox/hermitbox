// SPDX-License-Identifier: Apache-2.0
/** Native handles keep agent authority scoped and never send or serialize SSH private keys. */
import { expect, test } from 'bun:test'
import { SDK_DEFAULTS } from '../src/generated/defaults.ts'
import { TOOL_DEFAULTS } from '../src/generated/tools.ts'
import { Hermitbox } from '../src/index.ts'

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
test('desktop/browser binary calls and SSH registration use their storage owners once', async () => {
  const calls: { path: string; auth: string | null; body: unknown }[] = []
  let transport: string | undefined = 'tcp'
  const client = new Hermitbox({
    url: 'http://control.test',
    key: 'project',
    fetch: (async (input, init) => {
      const path = new URL(String(input)).pathname,
        body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({
        path,
        body,
        auth: new Headers(init?.headers).get('authorization'),
      })
      if (path.endsWith('/token'))
        return Response.json({
          token: 'scoped',
          url: 'http://agent.test',
          expiresAt: Date.now() / SDK_DEFAULTS.secondMs + 300,
          epoch: 1,
        })
      if (path === '/_hermitbox/health')
        return Response.json({ toolsVersion: TOOL_DEFAULTS.version })
      if (path.endsWith('/screenshot'))
        return new Response(png, { headers: { 'content-type': 'image/png' } })
      if (path === '/_hermitbox/ssh')
        return Response.json({
          id: 'a',
          key: 'PRIVATE-ONCE',
          hostKey: 'ecdsa-sha2-nistp384 public',
          port: 1234,
          slot: 2,
          user: 'hermitbox',
          expiresAt: 123,
          running: true,
          webSocket: true,
        })
      if (path === '/v1/sandboxes/one/ssh')
        return Response.json(
          init?.method === 'DELETE'
            ? { revoked: true }
            : {
                id: 'a',
                host: 'one.test',
                port: 22000,
                user: 'hermitbox',
                transport,
                hostKey: 'ecdsa-sha2-nistp384 public',
                expiresAt: 123,
              },
        )
      if (path === '/_hermitbox/mounts')
        return Response.json({
          mounts: [
            {
              bucket: 's3://test',
              path: '/mnt/data',
              state: 'mounted',
              backend: 'rclone',
              readOnly: false,
            },
          ],
        })
      if (path.startsWith('/_hermitbox/'))
        return Response.json({ url: 'http://preview.test', expiresAt: 123 })
      return Response.json({
        id: 'one',
        isolation: 'container',
        state: 'running',
        agent: { url: 'http://agent.test' },
        endpoints: [],
      })
    }) as typeof fetch,
  })
  const box = await client.sandbox('one')
  expect(await box.desktop.screenshot()).toEqual(png)
  await box.desktop.click(20, 30)
  await box.desktop.type('text')
  await box.desktop.key('Return')
  await box.desktop.move(4, 5)
  await box.desktop.scroll(0, 1)
  expect(await box.browser.screenshot('https://page.test')).toEqual(png)
  const access = await box.ssh()
  expect(access.transport).toBe('tcp')
  expect(access.key).toBe('PRIVATE-ONCE')
  expect(JSON.stringify(access)).not.toContain('PRIVATE-ONCE')
  expect(calls.find((c) => c.path === '/v1/sandboxes/one/ssh')?.body).toEqual({
    id: 'a',
  })
  expect(calls.filter((c) => c.path === '/_hermitbox/ssh')).toHaveLength(1)
  expect((await box.mounts())[0]?.bucket).toBe('s3://test')
  transport = undefined
  await expect(box.ssh()).rejects.toThrow('supported transport')
  expect(calls.some((call) => call.path === '/_hermitbox/ssh/a')).toBe(true)
  await box.ssh.revoke()
  expect(
    calls
      .filter((c) => c.path.startsWith('/_hermitbox/'))
      .every((c) => c.auth === 'Bearer scoped'),
  ).toBe(true)
  expect(JSON.stringify(calls)).not.toContain('PRIVATE-ONCE')
})
test('a named browser engine is sent, and refused by an agent that predates it', async () => {
  const opened: unknown[] = []
  let engines: string[] | undefined = ['chromium', 'lightpanda']
  const client = new Hermitbox({
    url: 'http://control.test',
    key: 'project',
    fetch: (async (input, init) => {
      const path = new URL(String(input)).pathname
      if (path.endsWith('/token'))
        return Response.json({
          token: 'scoped',
          url: 'http://agent.test',
          expiresAt: Date.now() / SDK_DEFAULTS.secondMs + 300,
          epoch: 1,
        })
      if (path === '/_hermitbox/health')
        return Response.json({
          toolsVersion: TOOL_DEFAULTS.version,
          browserEngines: engines,
        })
      if (path === '/_hermitbox/browser') {
        opened.push(
          typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        )
        return Response.json({
          url: 'http://preview.test',
          expiresAt: 123,
          engine: 'lightpanda',
        })
      }
      return Response.json({
        id: 'one',
        project: 'default',
        state: 'running',
        isolation: 'container',
        node: null,
        epoch: 1,
        agent: { url: 'http://agent.test' },
        files: true,
        endpoints: [],
        usage: null,
        issues: [],
        createdAt: '',
        updatedAt: '',
        expiresAt: null,
      })
    }) as typeof fetch,
  })
  const box = await client.sandbox('one')
  expect((await box.browser({ engine: 'lightpanda' })).engine).toBe(
    'lightpanda',
  )
  await box.browser()
  expect(opened).toEqual([{ engine: 'lightpanda' }, undefined])
  engines = undefined
  await expect(box.browser({ engine: 'lightpanda' })).rejects.toThrow(
    'does not offer the lightpanda browser engine',
  )
  expect(opened).toHaveLength(2)
})
