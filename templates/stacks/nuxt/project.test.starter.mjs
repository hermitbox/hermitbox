// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { test } from 'node:test'

test('the built Nitro server renders the home page', async (t) => {
  const server = spawn(process.execPath, ['.output/server/index.mjs'], {
    env: { ...process.env, NITRO_HOST: '127.0.0.1', NITRO_PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 30_000,
  })
  const exited = once(server, 'exit')
  t.after(async () => {
    server.kill()
    await exited
  })
  let origin
  for await (const line of createInterface({ input: server.stdout })) {
    const match = line.match(/^(?:➜ )?Listening on:? (http:\/\/127\.0\.0\.1:\d+\/?)/)
    if (match) {
      origin = match[1]
      break
    }
  }
  assert.ok(origin, 'the production server exited before it listened')
  const response = await fetch(origin)
  assert.ok(response.ok)
  assert.match(await response.text(), /<h1[^>]*>Welcome to hermitbox<\/h1>/)
})
