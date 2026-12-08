// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `hermitbox node` finds a running user installation's operator API, on the port its supervisor
 * chose, with the token from its credentials, where the environment names none. */
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { createPrivateFile } from '../../deploy/image-state.ts'
import { IMAGE_PORTS } from '../../deploy/local-layout.ts'
import { processStart } from '../../deploy/supervisor-process.ts'
import { localOperator, operatorAccess } from '../src/operator-access.ts'
import { writeInstallation } from '../src/up-local-record.ts'
import { userPaths } from '../src/up-paths.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A user installation whose supervisor is running and ready, its operator on `port`. */
function installation(port: number, token: string) {
  const home = mkdtempSync(join(tmpdir(), 'hermitbox-operator-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  const paths = userPaths({}, home)
  for (const path of [paths.config, paths.data, paths.state, paths.runtime])
    mkdirSync(path, { recursive: true, mode: 0o700 })
  const bundle = join(paths.data, 'releases/fixture')
  writeInstallation({
    version: HERMITBOX_VERSION,
    digest: 'a'.repeat(64),
    bundle,
    preset: 'user',
    tier: 'process',
    runtime: 'process',
    apiUrl: 'http://127.0.0.1:7331',
    clientConfig: paths.client,
    paths,
    userUnit: false,
    enabledLinger: false,
  })
  // The supervisor is known by its command line, which names the bundle's program.
  const child = Bun.spawn(
    ['sh', '-c', 'read -r finish', join(bundle, 'bin/hermitbox-image.real')],
    { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' },
  )
  cleanups.push(async () => {
    child.kill('SIGKILL')
    await child.exited
  })
  createPrivateFile(
    join(paths.runtime, 'supervisor.json'),
    JSON.stringify({
      pid: child.pid,
      start: processStart(child.pid),
      bundle,
      state: paths.state,
      ready: true,
      controlPort: 1,
      operatorPort: port,
    }),
  )
  createPrivateFile(
    join(paths.config, 'credentials.json'),
    JSON.stringify({ operator: token }),
  )
  return paths
}

test("a user installation's own operator API and token are used where none is named", async () => {
  const token = 'operator-token-of-this-installation'
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) =>
      request.headers.get('authorization') === `Bearer ${token}` &&
      new URL(request.url).pathname === '/fleet/v1/nodes'
        ? Response.json({ nodes: [] })
        : new Response(null, { status: 401 }),
  })
  cleanups.push(() => server.stop(true))
  const paths = installation(server.port as number, token)
  const access = operatorAccess({}, () => localOperator(paths))
  expect(access).toEqual({ base: `http://127.0.0.1:${server.port}`, token })
  const listed = await fetch(`${access.base}/fleet/v1/nodes`, {
    headers: { authorization: `Bearer ${access.token}` },
  })
  expect(await listed.json()).toEqual({ nodes: [] })
})

test('a named operator API is used as named, and nothing local is read for it', () => {
  let read = false
  const local = () => {
    read = true
    return { url: 'http://127.0.0.1:1', token: 'local' }
  }
  expect(
    operatorAccess(
      {
        HERMITBOX_OPERATOR_API: 'http://operator.test',
        HERMITBOX_OPERATOR_TOKEN: 'named',
      },
      local,
    ),
  ).toEqual({ base: 'http://operator.test', token: 'named' })
  expect(read).toBe(false)
  expect(() =>
    operatorAccess({ HERMITBOX_OPERATOR_API: 'http://operator.test' }, local),
  ).toThrow('Set HERMITBOX_OPERATOR_TOKEN')
})

test('without an installation running, the token must be named', () => {
  expect(() => operatorAccess({}, () => undefined)).toThrow(
    'Set HERMITBOX_OPERATOR_TOKEN',
  )
  expect(
    operatorAccess({ HERMITBOX_OPERATOR_TOKEN: 't' }, () => undefined),
  ).toEqual({ base: `http://127.0.0.1:${IMAGE_PORTS.operator}`, token: 't' })
})
