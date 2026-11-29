// SPDX-License-Identifier: AGPL-3.0-only
/** Native readiness connects to the sandbox, even if its HTTP proxy reports success for other URLs. */
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('Rust readiness reads the local server when an HTTP proxy is configured', async () => {
  let localHits = 0
  let proxyHits = 0
  const app = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => {
      localHits++
      return new Response('ready')
    },
  })
  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => {
      proxyHits++
      return new Response('proxy')
    },
  })
  try {
    const preview = builtinTemplate('rust')?.preview
    if (!preview?.check) throw new Error('Missing Rust readiness command')
    const cmd = preview.check.map((word) =>
      word.replace(`127.0.0.1:${preview.port}`, `127.0.0.1:${app.port}`),
    )
    const child = Bun.spawn(cmd, {
      env: {
        ...Bun.env,
        http_proxy: proxy.url.href,
        HTTP_PROXY: proxy.url.href,
        NO_PROXY: '',
        no_proxy: '',
      },
      stderr: 'pipe',
    })
    const stop = setTimeout(() => child.kill(), 5000)
    try {
      expect(await child.exited).toBe(0)
    } finally {
      clearTimeout(stop)
    }
    expect(proxyHits).toBe(0)
    expect(localHits).toBe(1)
  } finally {
    app.stop(true)
    proxy.stop(true)
  }
})
