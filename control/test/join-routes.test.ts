// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * What a joining host fetches from the node endpoint (join-routes.ts), as join.sh and `hermitboxd
 * join` read it, and the release the upgrade rollout reads from the same binary.
 */

import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatusCodes } from 'http-status-codes'
import { verifyBootstrapOffer } from '../../cli/src/join-trust.ts'
import { HERMITBOX_VERSION } from '../src/generated/release.ts'
import {
  bootstrapHash,
  bootstrapStatement,
  joinBootstrapScript,
} from '../src/join-bootstrap.ts'
import { hermitboxdRelease, joinRoutes } from '../src/join-routes.ts'
import { caSha256 } from '../src/join-token.ts'
import { RELEASE_SIGNATURE_BYTES } from '../src/release-signature.ts'
import type { UpgradeOffer } from '../src/wire.ts'

describe('the join routes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'blockly-join-'))
  const caPem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'
  const get = (
    hermitboxdBin: string,
    path: string,
    release: UpgradeOffer | null = null,
  ) =>
    joinRoutes({ caPem, hermitboxdBin, release }).request(
      `https://endpoint/fleet/v1/${path}`,
    )

  test('the CA is served byte for byte, so the token’s hash checks it', async () => {
    const served = await (await get('', 'ca.pem')).text()
    expect(caSha256(served)).toBe(caSha256(caPem))
  })

  test('join.sh carries daemon.json and is a script sh reads', async () => {
    const script = await (await get('', 'join.sh')).text()
    const daemonJson = readFileSync(
      new URL('../src/daemon.json', import.meta.url),
      'utf8',
    )
    expect(script).toContain(daemonJson.trimEnd())
    expect(script).not.toContain('@DAEMON_JSON@')
    expect(script).not.toContain('@AGENT_INSTALL@')
    writeFileSync(join(dir, 'join.sh'), script)
    expect(spawnSync('sh', ['-n', join(dir, 'join.sh')]).status).toBe(0)
  })

  test('hermitboxd and its sha256, in the form sha256sum -c reads', async () => {
    const bin = join(dir, 'hermitboxd')
    writeFileSync(bin, 'a static hermitboxd')
    const binary = Buffer.from(await (await get(bin, 'blocklyd')).arrayBuffer())
    expect(binary.toString()).toBe('a static hermitboxd')
    const sum = await (await get(bin, 'blocklyd.sha256')).text()
    expect(sum).toBe(
      `${createHash('sha256').update(binary).digest('hex')}  hermitboxd\n`,
    )
  })

  test('joining hosts receive the agent and its verified checksum before enrollment', async () => {
    const agentBin = join(dir, 'hermitbox-agent')
    writeFileSync(agentBin, 'static agent fixture')
    const routes = joinRoutes({
      caPem,
      hermitboxdBin: '',
      agentBin,
      release: null,
    })
    const binary = Buffer.from(
      await (
        await routes.request('https://endpoint/fleet/v1/hermitbox-agent')
      ).arrayBuffer(),
    )
    expect(binary.toString()).toBe('static agent fixture')
    expect(
      await (
        await routes.request('https://endpoint/fleet/v1/hermitbox-agent.sha256')
      ).text(),
    ).toBe(
      `${createHash('sha256').update(binary).digest('hex')}  hermitbox-agent\n`,
    )
    const script = await (
      await routes.request('https://endpoint/fleet/v1/join.sh')
    ).text()
    expect(script.indexOf('hermitbox-agent.sha256')).toBeLessThan(
      script.indexOf('/usr/local/bin/hermitboxd join'),
    )
    expect(script).toContain('sha256sum -c --quiet hermitbox-agent.sha256')
    writeFileSync(join(dir, 'agent-join.sh'), script)
    expect(spawnSync('sh', ['-n', join(dir, 'agent-join.sh')]).status).toBe(0)
  })

  test('without a hermitboxd, each answers 404 and says why', async () => {
    for (const path of ['blocklyd', 'blocklyd.sha256', 'blocklyd.json']) {
      const answer = await get(join(dir, 'missing'), path)
      expect(answer.status).toBe(StatusCodes.NOT_FOUND)
      expect(await answer.text()).toContain('HERMITBOX_HERMITBOXD_BIN')
    }
  })

  test('bootstrap metadata authenticates the exact rendered script and both executable hashes', async () => {
    const bin = join(dir, 'bootstrap-daemon'),
      agentBin = join(dir, 'bootstrap-agent')
    writeFileSync(bin, 'daemon bytes')
    writeFileSync(agentBin, 'agent bytes')
    const script = joinBootstrapScript(
      readFileSync(new URL('../src/join.sh', import.meta.url), 'utf8'),
      readFileSync(new URL('../src/daemon.json', import.meta.url), 'utf8'),
      bootstrapHash(readFileSync(bin)),
      bootstrapHash(readFileSync(agentBin)),
    )
    const key = generateKeyPairSync('ml-dsa-65')
    const signature = sign(
      null,
      Buffer.from(bootstrapStatement(HERMITBOX_VERSION, bootstrapHash(script))),
      key.privateKey,
    )
    writeFileSync(`${bin}.bootstrap.sig`, signature)
    const routes = joinRoutes({
      caPem,
      hermitboxdBin: bin,
      agentBin,
      release: {
        version: HERMITBOX_VERSION,
        sha256: bootstrapHash(readFileSync(bin)),
      },
    })
    expect(
      await (
        await routes.request('https://endpoint/fleet/v1/bootstrap.sh')
      ).text(),
    ).toBe(script)
    const offer = await (
      await routes.request('https://endpoint/fleet/v1/bootstrap.json')
    ).json()
    expect(
      verifyBootstrapOffer(
        offer,
        key.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      ).sha256,
    ).toBe(bootstrapHash(script))
    const statementFile = join(dir, 'bootstrap.statement')
    const prepared = spawnSync(process.execPath, [
      'control/tools/join-bootstrap.ts',
      bin,
      agentBin,
      statementFile,
    ])
    expect(prepared.status, prepared.stderr.toString()).toBe(0)
    expect(readFileSync(statementFile, 'utf8')).toBe(
      bootstrapStatement(HERMITBOX_VERSION, bootstrapHash(script)),
    )
  })

  test('the release the rollout offers is the binary’s own version and sha256, or none', async () => {
    const bin = join(dir, 'versioned')
    writeFileSync(bin, '#!/bin/sh\necho "hermitboxd 0.3.0"\n')
    chmodSync(bin, 0o755)
    expect(await hermitboxdRelease(bin)).toEqual({
      version: '0.3.0',
      sha256: createHash('sha256').update(readFileSync(bin)).digest('hex'),
    })
    expect(await hermitboxdRelease(join(dir, 'missing'))).toBeNull()
    const broken = join(dir, 'broken')
    writeFileSync(broken, '#!/bin/sh\nexit 1\n')
    chmodSync(broken, 0o755)
    expect(await hermitboxdRelease(broken)).toBeNull()
  })

  test('the release’s signature beside the binary is passed on, in hex, and nothing else is', async () => {
    const bin = join(dir, 'signed')
    writeFileSync(bin, '#!/bin/sh\necho "hermitboxd 0.3.0"\n')
    chmodSync(bin, 0o755)
    const signature = Buffer.alloc(RELEASE_SIGNATURE_BYTES, 7)
    writeFileSync(`${bin}.sig`, signature)
    const release = await hermitboxdRelease(bin)
    expect(release).toEqual({
      version: '0.3.0',
      sha256: createHash('sha256').update(readFileSync(bin)).digest('hex'),
      signature: signature.toString('hex'),
    })
    // What `hermitboxd upgrade` asks for.
    expect(await (await get(bin, 'blocklyd.json', release)).json()).toEqual(
      release,
    )
    writeFileSync(`${bin}.sig`, 'not a signature')
    expect(await hermitboxdRelease(bin)).not.toHaveProperty('signature')
    // An Ed25519 signature's length is no release's.
    writeFileSync(
      `${bin}.sig`,
      sign(null, Buffer.from('x'), generateKeyPairSync('ed25519').privateKey),
    )
    expect(await hermitboxdRelease(bin)).not.toHaveProperty('signature')
  })

  test('non-ENOENT release artifact errors reject rather than masquerading as missing', async () => {
    const file = join(dir, 'regular-file')
    writeFileSync(file, 'x')
    await expect(hermitboxdRelease(dir)).rejects.toThrow()
    await expect(hermitboxdRelease(join(file, 'nested'))).rejects.toThrow()
    expect((await get(dir, 'blocklyd')).status).toBe(
      StatusCodes.INTERNAL_SERVER_ERROR,
    )
    expect((await get(dir, 'blocklyd.sha256')).status).toBe(
      StatusCodes.INTERNAL_SERVER_ERROR,
    )
  })
})
