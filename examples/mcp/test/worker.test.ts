// SPDX-License-Identifier: AGPL-3.0-only
/** Tests that no other page may frame the demo's page or the Worker's answers. */
import { expect, mock, test } from 'bun:test'

// One `bun test` run shares this mock with every test file after it, so it
// carries each export they import (integrations/cloudflare's WorkerEntrypoint).
class Base {
  ctx: unknown
  env: unknown
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx
    this.env = env
  }
}
mock.module('cloudflare:workers', () => ({
  DurableObject: Base,
  WorkerEntrypoint: Base,
}))
const { default: worker } = await import('../src/worker.ts')

test('no other page may frame the page or an answer', async () => {
  const env = {
    TURNSTILE_SITE_KEY: 'key',
    GATE: {
      idFromName: () => 'gate',
      get: () => ({ counts: async () => ({ awake: 0, sandboxes: 0 }) }),
    },
    ASSETS: { fetch: async () => new Response('page') },
  } as never
  for (const path of ['/', '/api/config']) {
    const response = await worker.fetch(
      new Request(`https://mcp.example${path}`),
      env,
      {} as never,
    )
    expect(response.headers.get('content-security-policy')).toBe(
      "frame-ancestors 'none'",
    )
    expect(response.headers.get('x-frame-options')).toBe('DENY')
  }
})

test("the page's own files forbid framing too", async () => {
  const headers = await Bun.file(
    new URL('../public/_headers', import.meta.url),
  ).text()
  expect(headers).toContain("Content-Security-Policy: frame-ancestors 'none'")
  expect(headers).toContain('X-Frame-Options: DENY')
})
