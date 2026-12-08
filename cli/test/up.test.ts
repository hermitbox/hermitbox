// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Installer checks are read-only; file and credential operations are idempotent and checksum failures stop installation. */
import { expect, spyOn, test } from 'bun:test'
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import gvisor from '../../deploy/gvisor.json'
import vmImages from '../../templates/vm-tools/image-inputs.json'
import { BUILTIN_TEMPLATES } from '../src/builtin-template.ts'
import * as joining from '../src/join.ts'
import { runInstallCommand, up } from '../src/up.ts'
import { FLEET_HERMITBOXD_BIN, installBinary } from '../src/up-assets.ts'
import { configurations } from '../src/up-config.ts'
import {
  readEnvironment,
  writeChanged,
  writeEnvironment,
} from '../src/up-files.ts'
import {
  dockerReloadConfiguration,
  GVISOR_PREFIX,
  gvisorInstallProblem,
  gvisorRuntimes,
  hostInstallProblem,
  installGvisor,
  waitForGvisorRuntime,
} from '../src/up-host.ts'
import {
  defaultAllowedImages,
  ensureAgentPublicOrigin,
  insertAgentPublicOrigin,
  refreshDefaultImages,
  replaceDefaultImages,
  serverAgentPublicOrigin,
} from '../src/up-images.ts'
import { container, service } from '../src/up-units.ts'

test('the node preset forwards only the image entries chosen on the host', async () => {
  const previous = process.env.HERMITBOX_NODE_ALLOW_IMAGES
  const previousToken = process.env.HERMITBOX_JOIN_TOKEN
  const join = spyOn(joining, 'joinHost').mockResolvedValue(undefined)
  const token = 'fixture-token'
  const install = () => up(['--preset', 'node'])
  try {
    process.env.HERMITBOX_JOIN_TOKEN = token
    delete process.env.HERMITBOX_NODE_ALLOW_IMAGES
    await install()
    expect(join).toHaveBeenLastCalledWith(token, { args: [] })
    process.env.HERMITBOX_NODE_ALLOW_IMAGES = ''
    await install()
    expect(join).toHaveBeenLastCalledWith(token, { args: [] })

    const digest = `registry.example/team/tools@sha256:${'a'.repeat(64)}`
    process.env.HERMITBOX_NODE_ALLOW_IMAGES = `alpine:,${digest}`
    await install()
    expect(join).toHaveBeenLastCalledWith(token, {
      args: ['--allow-image', 'alpine:', '--allow-image', digest],
    })

    process.env.HERMITBOX_NODE_ALLOW_IMAGES = 'alpine:,,node:'
    await expect(install()).rejects.toThrow()
    expect(join).toHaveBeenCalledTimes(3)
  } finally {
    join.mockRestore()
    if (previous === undefined) delete process.env.HERMITBOX_NODE_ALLOW_IMAGES
    else process.env.HERMITBOX_NODE_ALLOW_IMAGES = previous
    if (previousToken === undefined) delete process.env.HERMITBOX_JOIN_TOKEN
    else process.env.HERMITBOX_JOIN_TOKEN = previousToken
  }
})

test('unsupported distributions name missing packages before installation', () => {
  expect(hostInstallProblem(false, false, 'fedora')).toContain(
    'Missing Docker and nftables',
  )
  expect(hostInstallProblem(true, false, 'fedora')).toContain(
    'Missing nftables',
  )
  expect(hostInstallProblem(true, true, 'fedora')).toBeNull()
  expect(hostInstallProblem(false, false, 'debian')).toBeNull()
})

test('a server names the unavailable gVisor architecture', () => {
  expect(gvisorInstallProblem('x64')).toBeNull()
  expect(gvisorInstallProblem('arm64')).toContain('this host is arm64')
  expect(gvisorInstallProblem('riscv64')).toContain(
    'the pinned gVisor release supports x64',
  )
})

test('a Docker reload retains explicit proxy policy and completes an enabled proxy path', () => {
  const existing = {
    'userland-proxy': true,
    'userland-proxy-path': '/chosen/proxy',
    unrelated: 'kept',
  }
  const missing = () => null
  expect(dockerReloadConfiguration(existing, missing)).toBe(existing)
  const disabled = { 'userland-proxy': false, unrelated: 'kept' }
  expect(dockerReloadConfiguration(disabled, missing)).toBe(disabled)
  const absent = { unrelated: 'kept' }
  expect(dockerReloadConfiguration(absent, missing)).toBe(absent)
  expect(
    dockerReloadConfiguration(
      { 'userland-proxy': true },
      (path) => (path === 'docker-proxy' ? '/engine/bin/docker-proxy' : null),
      () => false,
      () => 28,
    ),
  ).toEqual({
    'userland-proxy': true,
    'userland-proxy-path': '/engine/bin/docker-proxy',
  })
  expect(() =>
    dockerReloadConfiguration(
      { 'userland-proxy': true },
      missing,
      () => false,
      () => 28,
    ),
  ).toThrow('docker-proxy is unavailable')
  expect(() =>
    dockerReloadConfiguration(
      { 'userland-proxy': true },
      missing,
      () => true,
      () => 28,
    ),
  ).toThrow('sets userland-proxy-path by command line')
  const older = { 'userland-proxy': true }
  expect(
    dockerReloadConfiguration(
      older,
      missing,
      () => true,
      () => 24,
    ),
  ).toBe(older)
})

test('the server preset registers runsc beside existing runtimes and refuses a changed release', async () => {
  expect(
    gvisorRuntimes(
      { runtimes: { crun: { path: '/usr/bin/crun' } } },
      '/opt/hermitbox/gvisor',
    ),
  ).toEqual({
    crun: { path: '/usr/bin/crun' },
    runsc: { path: '/opt/hermitbox/gvisor/runsc' },
  })
  expect(gvisorRuntimes({})).toEqual({
    runsc: { path: join(GVISOR_PREFIX, gvisor.version, 'runsc') },
  })
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-gvisor-'))
  const server = Bun.serve({
    port: 0,
    fetch: () => new Response('not the pinned release'),
  })
  const ran: string[][] = []
  try {
    const install = installGvisor(
      async (args) => void ran.push(args),
      join(dir, 'gvisor'),
      `${server.url}x`,
    )
    await expect(install).rejects.toThrow('does not match its pinned SHA-512')
    expect(ran).toEqual([])
    expect(() => statSync(join(dir, 'gvisor'))).toThrow()
  } finally {
    server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an acknowledged Docker reload waits for the pinned runtime instead of an earlier pin', async () => {
  const current = join(GVISOR_PREFIX, gvisor.version, 'runsc')
  const previous = '/opt/hermitbox/gvisor/earlier/runsc'
  const paths = [{ runsc: { path: previous } }, { runsc: { path: current } }]
  let observed = 0
  await waitForGvisorRuntime(current, async () => paths[observed++])
  expect(observed).toBe(2)
  observed = 0
  await waitForGvisorRuntime(previous, async () => paths[1 - observed++])
  expect(observed).toBe(2)
  await expect(
    waitForGvisorRuntime(current, async () => paths[0], performance.now()),
  ).rejects.toThrow('did not register the pinned gVisor executable')
})

test('a slow Docker read may take the rest of the wait, not a second', async () => {
  const current = join(GVISOR_PREFIX, gvisor.version, 'runsc')
  const allowed: number[] = []
  await waitForGvisorRuntime(current, async (timeoutMs: number) => {
    allowed.push(timeoutMs)
    // The read's own spawn takes the timeout as given, so Bun's check of it is the real one.
    await Bun.spawn(['true'], { timeout: timeoutMs }).exited
    return { runsc: { path: current } }
  })
  expect(allowed).toHaveLength(1)
  expect(allowed[0]).toBeGreaterThan(MINUTE_MS / 2)
})

test('a read that cannot be made fails the wait at once instead of being retried', async () => {
  const current = join(GVISOR_PREFIX, gvisor.version, 'runsc')
  let reads = 0
  const started = performance.now()
  await expect(
    waitForGvisorRuntime(current, async () => {
      reads++
      throw new Error('docker is not installed')
    }),
  ).rejects.toThrow('docker is not installed')
  expect(reads).toBe(1)
  expect(performance.now() - started).toBeLessThan(SECOND_MS)
})

test('check mode reports prerequisites without generating credentials', async () => {
  const result = await up([
    '--preset',
    'server',
    '--check',
    '--domain',
    'hermitbox.test',
  ])
  expect(JSON.stringify(result)).not.toContain('HERMITBOX_API_KEY')
  expect(result).toHaveProperty('domain', 'hermitbox.test')
})
test("a local preset's check lists what that preset installs, never the server's", async () => {
  const server = (await up(['--preset', 'server', '--check'])) as {
    actions: Array<{ item: string }>
  }
  // The container preset's paths are root's, so only root checks it.
  for (const preset of process.getuid?.() === 0
    ? ['user', 'container']
    : ['user']) {
    const result = (await up(['--preset', preset, '--check'])) as {
      preset: string
      actions: Array<{ item: string; needed: boolean }>
      changes: boolean
    }
    expect(result).toMatchObject({ preset, changes: false })
    expect(result).not.toHaveProperty('domain')
    const items = result.actions.map((action) => action.item)
    expect(items).toContain('release bundle')
    for (const action of server.actions)
      expect(items).not.toContain(action.item)
  }
})
test('root-only environment files and generated secrets are stable on a second run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-up-'))
  try {
    const first = await configurations('hermitbox.test', dir),
      second = await configurations('hermitbox.test', dir)
    expect(first.fresh).toBe(true)
    expect(second.fresh).toBe(false)
    expect(second.changed).toBe(false)
    expect(second.edgeChanged).toBe(false)
    expect(second.control.HERMITBOX_CA_KEY).toBe(first.control.HERMITBOX_CA_KEY)
    expect(first.control.HERMITBOX_PROVIDER_SEAL_KEY).toBeTruthy()
    expect(first.control.HERMITBOX_PROVIDER_SEAL_KEY).not.toBe(
      first.control.HERMITBOX_OPERATOR_TOKEN,
    )
    expect(second.control.HERMITBOX_PROVIDER_SEAL_KEY).toBe(
      first.control.HERMITBOX_PROVIDER_SEAL_KEY,
    )
    expect(first.control.HERMITBOX_ARCHIVE_KEYS).toMatch(/^AGE-SECRET-KEY-PQ-1/)
    expect(second.control.HERMITBOX_ARCHIVE_KEYS).toBe(
      first.control.HERMITBOX_ARCHIVE_KEYS,
    )
    for (const name of ['control', 'edge', 'store', 'postgres'])
      expect(statSync(join(dir, `${name}.env`)).mode & 0o777).toBe(0o600)
    writeEnvironment(join(dir, 'escaped.env'), {
      VALUE: 'quotes" backslash\\ newline\n dollar$ backtick`',
    })
    expect(readEnvironment(join(dir, 'escaped.env')).VALUE).toBe(
      'quotes" backslash\\ newline\n dollar$ backtick`',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('fleet artifacts migrate the managed path and preserve custom paths and credentials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-up-migration-'))
  try {
    const first = await configurations('hermitbox.test', dir)
    expect(first.control.HERMITBOX_HERMITBOXD_BIN).toBe(FLEET_HERMITBOXD_BIN)
    const file = join(dir, 'control.env')
    for (const old of [undefined, '/usr/local/bin/hermitboxd']) {
      const previous = { ...first.control }
      if (old) previous.HERMITBOX_HERMITBOXD_BIN = old
      else delete previous.HERMITBOX_HERMITBOXD_BIN
      delete previous.HERMITBOX_PROVIDER_SEAL_KEY
      writeEnvironment(file, previous)
      const migrated = await configurations('hermitbox.test', dir)
      expect(migrated.control.HERMITBOX_HERMITBOXD_BIN).toBe(
        FLEET_HERMITBOXD_BIN,
      )
      expect(migrated.control.HERMITBOX_CA_KEY).toBe(
        first.control.HERMITBOX_CA_KEY,
      )
      expect(migrated.control.HERMITBOX_OPERATOR_TOKEN).toBe(
        first.control.HERMITBOX_OPERATOR_TOKEN,
      )
      expect(migrated.control.HERMITBOX_PROVIDER_SEAL_KEY).toBeUndefined()
    }
    writeEnvironment(file, {
      ...first.control,
      HERMITBOX_HERMITBOXD_BIN: '/srv/releases/hermitboxd',
    })
    expect(
      (await configurations('hermitbox.test', dir)).control
        .HERMITBOX_HERMITBOXD_BIN,
    ).toBe('/srv/releases/hermitboxd')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('installing identical binary bytes retains the inode and signature copies preserve bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-up-assets-'))
  try {
    const source = join(dir, 'hermitboxd')
    writeFileSync(source, Buffer.from([0, 1, 2]))
    const destination = join(dir, 'installed')
    expect(installBinary(source, destination)).toBe(true)
    const inode = statSync(destination).ino
    expect(installBinary(source, destination)).toBe(false)
    expect(statSync(destination).ino).toBe(inode)
    const signature = Buffer.from(Array.from({ length: 64 }, (_, i) => i + 128))
    writeChanged(join(dir, 'copied.sig'), signature, 0o644)
    expect(readFileSync(join(dir, 'copied.sig'))).toEqual(signature)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a server install admits the VM bundle images by digest only with its descriptor', () => {
  const base = defaultAllowedImages(false)
  expect(base.slice(0, 2)).toEqual(['alpine:', 'node:'])
  // The release's own built-in template images, by repository: they are built with the release,
  // after the CLI, so no digest can be pinned for them.
  const builtin = base.slice(2, 2 + BUILTIN_TEMPLATES.length)
  expect(builtin).toEqual(
    BUILTIN_TEMPLATES.map((name) => `ghcr.io/hermitbox/hermitbox-${name}:`),
  )
  expect(
    base
      .slice(2 + BUILTIN_TEMPLATES.length)
      .every((ref) => /@sha256:[a-f0-9]{64}$/.test(ref)),
  ).toBe(true)
  const pinned = defaultAllowedImages(true).slice(base.length)
  expect(pinned).toEqual(vmImages.map((image) => image.reference))
  for (const reference of pinned)
    expect(reference).toMatch(/^[a-z0-9./-]+@sha256:[0-9a-f]{64}$/)
})

test('a later server run moves only an unchanged default allowlist to the new pins', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-images-'))
  try {
    const previous = [
      'alpine:',
      'node:',
      `docker.io/library/alpine@sha256:${'1'.repeat(64)}`,
    ]
    const next = defaultAllowedImages(true)
    const node = (images: string[]) =>
      `deployment_id = "d"\nruntime = "auto"\n\n[workloads]\nallowed_images = ${JSON.stringify(images)}\n\n[fleet]\nurl = "u"\n`
    const config = join(dir, 'hermitboxd.toml')
    const record = join(dir, 'node-images.json')
    writeFileSync(record, JSON.stringify({ defaults: previous }))
    writeFileSync(config, node(previous))
    expect(refreshDefaultImages(next, config, record)).toBe(true)
    expect(readFileSync(config, 'utf8')).toBe(node(next))
    expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ defaults: next })
    expect(refreshDefaultImages(next, config, record)).toBe(false)
    // Removed, narrowed, replaced or reordered by the operator: the list is theirs.
    for (const own of [
      ['alpine:', 'node:'],
      ['alpine:'],
      ['alpine:', 'node:', `docker.io/library/alpine@sha256:${'2'.repeat(64)}`],
      [previous[2] as string, 'alpine:', 'node:'],
      [],
    ]) {
      expect(replaceDefaultImages(node(own), previous, next)).toBeUndefined()
      writeFileSync(record, JSON.stringify({ defaults: previous }))
      writeFileSync(config, node(own))
      expect(refreshDefaultImages(next, config, record)).toBe(false)
      expect(readFileSync(config, 'utf8')).toBe(node(own))
    }
    // No record: an install that named --allow-image, or one older than the record.
    rmSync(record)
    writeFileSync(config, node(previous))
    expect(refreshDefaultImages(next, config, record)).toBe(false)
    expect(readFileSync(config, 'utf8')).toBe(node(previous))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a later server run sets agent_public_origin only when absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-origin-'))
  try {
    const origin = 'http://127.0.0.1:7331'
    const config = join(dir, 'hermitboxd.toml')
    const base =
      'deployment_id = "d"\nruntime = "auto"\n\n[workloads]\nallowed_images = ["alpine:"]\n\n[fleet]\nurl = "u"\n'
    writeFileSync(config, base)
    expect(ensureAgentPublicOrigin(origin, config)).toBe(true)
    const after = readFileSync(config, 'utf8')
    expect(
      (
        Bun.TOML.parse(after) as {
          workloads: { agent_public_origin: string; allowed_images: string[] }
        }
      ).workloads,
    ).toEqual({
      agent_public_origin: origin,
      allowed_images: ['alpine:'],
    })
    expect(ensureAgentPublicOrigin(origin, config)).toBe(false)
    // An operator's own value is never rewritten.
    const custom = base.replace(
      '[workloads]\n',
      '[workloads]\nagent_public_origin = "https://custom.example"\n',
    )
    expect(insertAgentPublicOrigin(custom, origin)).toBeUndefined()
    writeFileSync(config, custom)
    expect(ensureAgentPublicOrigin(origin, config)).toBe(false)
    expect(readFileSync(config, 'utf8')).toBe(custom)
    // Commented or indented `[workloads]` headers are updated in place without duplicating the table.
    for (const header of ['[workloads] # host policy', '  [ workloads ]']) {
      const decorated = base.replace('[workloads]', header)
      const inserted = insertAgentPublicOrigin(decorated, origin)
      expect(inserted).toBeDefined()
      expect((inserted as string).match(/\[.*workloads.*\]/g)?.length).toBe(1)
      expect(
        (
          Bun.TOML.parse(inserted as string) as {
            workloads: { agent_public_origin: string }
          }
        ).workloads.agent_public_origin,
      ).toBe(origin)
    }
    // A dotted workloads table has no [workloads] header to insert under; decline rather than duplicate.
    const dotted =
      'deployment_id = "d"\nworkloads.allowed_images = ["alpine:"]\n'
    expect(insertAgentPublicOrigin(dotted, origin)).toBeUndefined()
    // A config without a [workloads] table gets one appended.
    const noSection = 'deployment_id = "d"\n'
    const appended = insertAgentPublicOrigin(noSection, origin)
    expect(appended).toBeDefined()
    expect(
      (
        Bun.TOML.parse(appended as string) as {
          workloads: { agent_public_origin: string }
        }
      ).workloads.agent_public_origin,
    ).toBe(origin)
    expect(serverAgentPublicOrigin(origin)).toBe(origin)
    // A server with a domain has no wildcard certificate or DNS for per-port subdomains, so its
    // ports are exposed on the API origin's path alias too.
    expect(serverAgentPublicOrigin('https://sandboxes.example.com')).toBe(
      'https://sandboxes.example.com',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('units read secrets from protected files and expose storage only on loopback', () => {
  expect(service('control')).toContain(
    'EnvironmentFile=/etc/hermitbox/control.env',
  )
  expect(service('edge')).toContain('CAP_NET_BIND_SERVICE')
  expect(container('postgres', '/usr/bin/docker')).toContain(
    '127.0.0.1:5432:5432',
  )
  expect(container('store', '/usr/bin/docker')).toContain('127.0.0.1:9000:9000')
  expect(container('postgres', '/usr/bin/docker')).not.toContain(
    'POSTGRES_PASSWORD=',
  )
})

test('storage units start their images by index digest, never by a tag alone', () => {
  const started = (name: 'postgres' | 'store') =>
    / --entrypoint \/bin\/sh (\S+) -c /.exec(
      container(name, '/usr/bin/docker'),
    )?.[1]
  expect(started('postgres')).toMatch(
    /^mirror\.gcr\.io\/library\/postgres:17\.12-alpine@sha256:[a-f0-9]{64}$/,
  )
  expect(started('store')).toMatch(
    /^ghcr\.io\/rustfs\/rustfs:1\.0\.0@sha256:[a-f0-9]{64}$/,
  )
})

test('failed install commands retain both output streams and redact enrollment tokens', async () => {
  const token = 'synthetic-enrollment-secret'
  const failure = await runInstallCommand(
    [
      process.execPath,
      '-e',
      'console.log("doctor stdout " + process.argv[1]); console.error("join stderr " + process.argv[1]); process.exit(1)',
      token,
    ],
    true,
    [token],
  ).then(
    () => '',
    (error) => String(error),
  )
  expect(failure).toContain('doctor stdout [redacted]')
  expect(failure).toContain('join stderr [redacted]')
  expect(failure).not.toContain(token)
})
