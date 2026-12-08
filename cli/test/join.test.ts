// SPDX-License-Identifier: AGPL-3.0-only
/** A fleet CA authenticates transport, never arbitrary host code. */
import { expect, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatusCodes } from 'http-status-codes'
import { FleetCa } from '../../control/src/ca.ts'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import {
  bootstrapHash,
  bootstrapOffer,
  bootstrapStatement,
  joinBootstrapScript,
} from '../../control/src/join-bootstrap.ts'
import { joinCommand, joinToken } from '../../control/src/join-token.ts'
import { FLEET_TLS, TLS13_ONLY_OPTIONS } from '../../control/src/tls.ts'
import { joinHost } from '../src/join.ts'
import { joinTarget, verifyBootstrapOffer } from '../src/join-trust.ts'

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

test('a compromised fleet endpoint cannot execute its mutable bootstrap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-join-trust-'))
  const pems = await FleetCa.generate('bootstrap')
  const ca = await FleetCa.fromPem(pems.certPem, pems.keyPem)
  const identity = await ca.identity('bootstrap', 'server', 1, {
    ips: ['127.0.0.1'],
  })
  const marker = join(dir, 'untrusted-executed')
  const script = `#!/bin/sh\nprintf compromised > ${quote(marker)}\n`
  const requests: string[] = []
  const fleetServerTls = (cert: string, key: string) =>
    ({
      cert,
      key,
      secureOptions: TLS13_ONLY_OPTIONS,
      ecdhCurve: FLEET_TLS.ecdhCurve,
      sigalgs: FLEET_TLS.sigalgs,
    }) as Bun.TLSOptions & { ecdhCurve: string; sigalgs: string }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    tls: fleetServerTls(identity.certPem, identity.keyPem),
    fetch(request) {
      const path = new URL(request.url).pathname
      requests.push(path)
      if (path.endsWith('/ca.pem')) return new Response(ca.pem)
      if (path.endsWith('/bootstrap.json'))
        return Response.json({
          version: HERMITBOX_VERSION,
          sha256: '0'.repeat(64),
        })
      return new Response(script)
    },
  })
  // The host's own CLI, independent of the fleet endpoint.
  writeFileSync(
    join(dir, 'hermitbox'),
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(new URL('../src/main.ts', import.meta.url).pathname)} "$@"\n`,
    { mode: 0o700 },
  )
  const point = {
    url: `https://127.0.0.1:${server.port}`,
    caPem: ca.pem,
    deployment: 'bootstrap',
  }
  try {
    const child = Bun.spawn(
      [
        'sh',
        '-c',
        joinCommand(point, joinToken(point, 'fixture-secret'), 'root'),
      ],
      {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [code, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ])
    expect(existsSync(marker)).toBe(false)
    expect(code).not.toBe(0)
    expect(stderr).toContain('signature')
    expect(requests).toContain('/fleet/v1/bootstrap.json')
  } finally {
    server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
})

async function servedBootstrap() {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-signed-bootstrap-'))
  const pems = await FleetCa.generate('signed-bootstrap')
  const ca = await FleetCa.fromPem(pems.certPem, pems.keyPem)
  const identity = await ca.identity('signed-bootstrap', 'server', 1, {
    ips: ['127.0.0.1'],
  })
  const keys = generateKeyPairSync('ml-dsa-65')
  const publicKey = keys.publicKey
    .export({ format: 'pem', type: 'spki' })
    .toString()
  const marker = join(dir, 'binary-executed')
  const binary = Buffer.from(`#!/bin/sh\nprintf executed > ${quote(marker)}\n`)
  const script = joinBootstrapScript(
    readFileSync(new URL('../../control/src/join.sh', import.meta.url), 'utf8'),
    readFileSync(
      new URL('../../control/src/daemon.json', import.meta.url),
      'utf8',
    ),
    bootstrapHash(binary),
    bootstrapHash(binary),
  )
  const state = {
    script,
    offer: bootstrapOffer(script),
    daemon: binary,
    agent: binary,
    redirect: false,
  }
  const resign = () => {
    state.offer.signature = sign(
      null,
      Buffer.from(bootstrapStatement(state.offer.version, state.offer.sha256)),
      keys.privateKey,
    ).toString('hex')
  }
  resign()
  const requested: string[] = []
  const tlsOptions: Bun.TLSOptions & { ecdhCurve: string; sigalgs: string } = {
    cert: identity.certPem,
    key: identity.keyPem,
    secureOptions: TLS13_ONLY_OPTIONS,
    ecdhCurve: FLEET_TLS.ecdhCurve,
    sigalgs: FLEET_TLS.sigalgs,
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    tls: tlsOptions,
    fetch(request) {
      const path = new URL(request.url).pathname
      requested.push(path)
      if (path.endsWith('/ca.pem')) return new Response(ca.pem)
      if (path.endsWith('/bootstrap.json'))
        return state.redirect
          ? new Response(null, {
              status: StatusCodes.MOVED_TEMPORARILY,
              headers: { location: '/redirected' },
            })
          : Response.json(state.offer)
      if (path.endsWith('/bootstrap.sh')) return new Response(state.script)
      if (path.endsWith('/blocklyd')) return new Response(state.daemon)
      if (path.endsWith('/hermitbox-agent')) return new Response(state.agent)
      // A compromised endpoint can forge matching checksums; the signed bootstrap ignores them.
      return new Response(`${bootstrapHash(state.daemon)}  hermitboxd\n`)
    },
  })
  const point = {
    url: `https://127.0.0.1:${server.port}`,
    caPem: ca.pem,
    deployment: 'signed-bootstrap',
  }
  return {
    state,
    publicKey,
    marker,
    requested,
    point,
    resign,
    signMessage: (value: string) =>
      sign(null, Buffer.from(value), keys.privateKey).toString('hex'),
    token: joinToken(point, 'fixture-secret'),
    close: () => {
      server.stop(true)
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('a signed bootstrap verifies both pinned executables without installing or executing them', async () => {
  const c = await servedBootstrap()
  try {
    await joinHost(c.token, { trustedKeys: c.publicKey, verifyOnly: true })
    expect(c.requested).toContain('/fleet/v1/blocklyd')
    expect(c.requested).toContain('/fleet/v1/hermitbox-agent')
    expect(c.requested.some((path) => path.endsWith('.sha256'))).toBe(false)
    expect(existsSync(c.marker)).toBe(false)
    expect(c.state.script.indexOf('release asset verification')).toBeLessThan(
      c.state.script.indexOf('apt-get update'),
    )
  } finally {
    c.close()
  }
})

test('modified signed bootstrap bytes never execute', async () => {
  const c = await servedBootstrap()
  try {
    c.state.script += `\nprintf compromised > ${quote(c.marker)}\n`
    await expect(
      joinHost(c.token, { trustedKeys: c.publicKey, verifyOnly: true }),
    ).rejects.toThrow('digest')
    expect(existsSync(c.marker)).toBe(false)
    expect(c.requested).not.toContain('/fleet/v1/blocklyd')
  } finally {
    c.close()
  }
})

for (const asset of ['daemon', 'agent'] as const)
  test(`substituted ${asset} and endpoint checksums cannot change a signed asset pin`, async () => {
    const c = await servedBootstrap()
    try {
      c.state[asset] = Buffer.from(
        `#!/bin/sh\nprintf malicious > ${quote(c.marker)}\n`,
      )
      await expect(
        joinHost(c.token, { trustedKeys: c.publicKey, verifyOnly: true }),
      ).rejects.toThrow('bootstrap failed')
      expect(existsSync(c.marker)).toBe(false)
      expect(c.requested).toContain('/fleet/v1/blocklyd')
      expect(c.requested).toContain('/fleet/v1/hermitbox-agent')
    } finally {
      c.close()
    }
  })

test('CA substitution stops before any authenticated bootstrap request', async () => {
  const c = await servedBootstrap()
  try {
    const token = joinToken(
      { ...c.point, caPem: 'another CA' },
      'fixture-secret',
    )
    await expect(
      joinHost(token, { trustedKeys: c.publicKey, verifyOnly: true }),
    ).rejects.toThrow('pin verification FAILED')
    expect(c.requested).toEqual(['/fleet/v1/ca.pem'])
  } finally {
    c.close()
  }
})

test('bootstrap redirects are refused', async () => {
  const c = await servedBootstrap()
  try {
    c.state.redirect = true
    await expect(
      joinHost(c.token, { trustedKeys: c.publicKey, verifyOnly: true }),
    ).rejects.toThrow('download refused')
    expect(c.requested).not.toContain('/redirected')
  } finally {
    c.close()
  }
})

test('endpoint keys, release rollback and another signing domain cannot authorize bootstrap', async () => {
  const c = await servedBootstrap()
  try {
    expect(() =>
      verifyBootstrapOffer({ ...c.state.offer, trustedKeys: c.publicKey }),
    ).toThrow('trusted release key')
    expect(verifyBootstrapOffer(c.state.offer, c.publicKey).sha256).toBe(
      c.state.offer.sha256,
    )
    // An Ed25519 key and its signature are no release's, whatever they sign.
    const ed25519 = generateKeyPairSync('ed25519')
    const statement = Buffer.from(
      bootstrapStatement(c.state.offer.version, c.state.offer.sha256),
    )
    const legacy = {
      ...c.state.offer,
      signature: sign(null, statement, ed25519.privateKey).toString('hex'),
    }
    const legacyKey = ed25519.publicKey
      .export({ format: 'pem', type: 'spki' })
      .toString()
    expect(() => verifyBootstrapOffer(legacy, legacyKey)).toThrow(
      'no valid release signature',
    )
    c.state.offer.version = '0.0.0'
    c.resign()
    expect(() => verifyBootstrapOffer(c.state.offer, c.publicKey)).toThrow(
      'older',
    )
    c.state.offer.version = HERMITBOX_VERSION
    c.state.offer.signature = c.signMessage(
      `hermitboxd release\n${HERMITBOX_VERSION}\n${c.state.offer.sha256}\n`,
    )
    expect(() => verifyBootstrapOffer(c.state.offer, c.publicKey)).toThrow(
      'trusted release key',
    )
    expect(() =>
      joinTarget(
        joinToken({ ...c.point, url: 'http://127.0.0.1' }, 'fixture-secret'),
      ),
    ).toThrow('HTTPS')
  } finally {
    c.close()
  }
})

test('the join token never reaches a process argument on its way to hermitboxd join', async () => {
  const c = await servedBootstrap()
  const bin = mkdtempSync(join(tmpdir(), 'hermitbox-join-argv-'))
  const log = join(bin, 'log')
  // Each wrapper records what another account could read: its arguments, and its environment's token.
  const record = (name: string, real: string, before = '') =>
    writeFileSync(
      join(bin, name),
      `#!/bin/sh\nprintf '%s argv: %s\\n%s env: %s\\n' ${name} "$*" ${name} "\${HERMITBOX_JOIN_TOKEN-unset}" >> ${quote(log)}\n${before}exec ${real} "$@"\n`,
      { mode: 0o700 },
    )
  record('sh', '/bin/sh')
  // The pasted line's sudo, as root already: it drops its --preserve-env option and runs the rest.
  record('sudo', '', 'shift\n')
  record(
    'hermitbox',
    `${quote(process.execPath)} ${quote(new URL('../src/main.ts', import.meta.url).pathname)}`,
  )
  const path = process.env.PATH
  try {
    process.env.PATH = `${bin}:${path}`
    await joinHost(c.token, { trustedKeys: c.publicKey, verifyOnly: true })
    const pasted = Bun.spawn(['/bin/sh', '-c', joinCommand(c.point, c.token)], {
      env: process.env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    await pasted.exited
    const lines = readFileSync(log, 'utf8').split('\n')
    const argv = lines.filter((line) => line.includes(' argv: '))
    expect(argv.filter((line) => line.includes(c.token))).toEqual([])
    expect(argv.some((line) => line.startsWith('sh argv: '))).toBe(true)
    expect(
      argv.some((line) =>
        line.startsWith(
          'sudo argv: --preserve-env=HERMITBOX_JOIN_TOKEN hermitbox node join',
        ),
      ),
    ).toBe(true)
    expect(
      argv.some((line) => line.startsWith('hermitbox argv: node join')),
    ).toBe(true)
    expect(
      lines.filter(
        (line) => line.startsWith('sh env: ') && line !== 'sh env: unset',
      ),
    ).toEqual([])
    expect(lines).toContain(`hermitbox env: ${c.token}`)
    expect(c.requested).toContain('/fleet/v1/blocklyd')
    expect(c.state.script).toContain(
      '/usr/local/bin/hermitboxd join "$@" <"$token_file"',
    )
  } finally {
    process.env.PATH = path
    rmSync(bin, { recursive: true, force: true })
    c.close()
  }
})

test('join bootstrap downloads refuse classical-only key exchange, classical certs and TLS 1.2 servers', async () => {
  const { createHash } = await import('node:crypto')
  const { createServer } = await import('node:https')
  const { publicTestCert } = await import('../../control/test/public-cert.ts')
  const { pinnedJoinDownloads } = await import('../src/join-download.ts')
  const pems = await FleetCa.generate('join-pq')
  const ca = await FleetCa.fromPem(pems.certPem, pems.keyPem)
  const identity = await ca.identity('join-pq', 'server', 1, {
    ips: ['127.0.0.1'],
  })
  const classical = await publicTestCert('join-pq', { ip: '127.0.0.1' })
  const cases = [
    {
      cert: identity.certPem,
      key: identity.keyPem,
      caPem: ca.pem,
      options: {
        minVersion: 'TLSv1.3' as const,
        ecdhCurve: 'X25519',
        sigalgs: FLEET_TLS.sigalgs,
      },
    },
    {
      cert: identity.certPem,
      key: identity.keyPem,
      caPem: ca.pem,
      options: {
        minVersion: 'TLSv1.2' as const,
        maxVersion: 'TLSv1.2' as const,
      },
    },
    {
      cert: classical.certPem,
      key: classical.keyPem,
      caPem: classical.certPem,
      options: {
        minVersion: 'TLSv1.3' as const,
        ecdhCurve: FLEET_TLS.ecdhCurve,
      },
    },
  ]
  for (const c of cases) {
    const hash = createHash('sha256').update(c.caPem).digest('hex')
    const server = createServer(
      { key: c.key, cert: c.cert, ...c.options },
      (_req, res) => res.end(c.caPem),
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    try {
      await expect(
        pinnedJoinDownloads(`https://127.0.0.1:${port}`, hash),
      ).rejects.toThrow('Bootstrap transport verification failed')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
})

test('joinHost stages binaries over X25519MLKEM768 without invoking host curl', async () => {
  const c = await servedBootstrap()
  const bin = mkdtempSync(join(tmpdir(), 'hermitbox-join-no-curl-'))
  const curlCalled = join(bin, 'curl-called')
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/sh\nprintf invoked > ${quote(curlCalled)}\nexit 99\n`,
    { mode: 0o700 },
  )
  const path = process.env.PATH
  try {
    expect(c.state.script).not.toContain('/fleet/v1/blocklyd')
    expect(c.state.script).not.toContain('/fleet/v1/hermitbox-agent')
    process.env.PATH = `${bin}:${path}`
    await joinHost(c.token, { trustedKeys: c.publicKey, verifyOnly: true })
    expect(existsSync(curlCalled)).toBe(false)
    expect(c.requested).toContain('/fleet/v1/blocklyd')
    expect(c.requested).toContain('/fleet/v1/hermitbox-agent')
  } finally {
    process.env.PATH = path
    rmSync(bin, { recursive: true, force: true })
    c.close()
  }
})

test('joinTarget validates bk1 version and CA hash algorithm and join.sh reads versioned tokens', async () => {
  const c = await servedBootstrap()
  try {
    const parsed = joinTarget(c.token)
    expect(parsed.url).toBe(c.point.url)
    const raw = JSON.parse(
      Buffer.from(c.token.slice('bk1.'.length), 'base64url').toString(),
    ) as Record<string, unknown>
    expect(raw.v).toBe(1)
    expect(raw.alg).toBe('sha256')
    const makeToken = (patch: Record<string, unknown>) =>
      `bk1.${Buffer.from(JSON.stringify({ ...raw, ...patch })).toString('base64url')}`
    // Legacy token omitting v/alg remains accepted.
    const { v: _v, alg: _a, ...legacy } = raw
    expect(
      joinTarget(
        `bk1.${Buffer.from(JSON.stringify(legacy)).toString('base64url')}`,
      ),
    ).toEqual(parsed)
    expect(() => joinTarget(makeToken({ v: 2 }))).toThrow(
      'Unsupported join token version',
    )
    expect(() => joinTarget(makeToken({ alg: 'sha512' }))).toThrow(
      'Unsupported join token CA hash algorithm',
    )
  } finally {
    c.close()
  }
})
