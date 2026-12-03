// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Sandbox capability verification accepts ML-DSA-65 keys and refuses classical or other ML-DSA algorithms. */
import { expect, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { SECOND_MS } from '../../control/src/durations.ts'
import { AGENT_ROUTE_PORT } from '../../control/src/edge-headers.ts'
import node from '../../openapi/node-writes.openapi.json'
import { sandboxToken } from '../src/sandbox-token.ts'
import type { EdgeRoute } from '../src/wire.ts'

function routeWithKey(publicKey: string): EdgeRoute {
  return {
    id: `one:${AGENT_ROUTE_PORT}`,
    sandbox: 'one',
    hostname: 'one.sandboxes.test',
    port: AGENT_ROUTE_PORT,
    front: 'http',
    publicPort: 80,
    epoch: 1,
    destination: '127.0.0.1:1',
    agent: {
      manifest: {
        portRevision: 0,
        exposed: [],
        activityAt: 0,
        activeStreams: 0,
        publicKey,
        port: { port: 2, hostPort: 1, endpoints: ['127.0.0.1:1'] },
        spares: [],
      },
    },
  }
}

function makeSignedToken(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  algorithm: string | null = null,
) {
  const now = Math.floor(Date.now() / SECOND_MS)
  const payload = {
    sandbox: 'one',
    epoch: 1,
    scope: 'sandbox',
    issuedAt: now,
    expiresAt: now + node['x-hermitbox-agent'].tokenLifetimeSeconds,
    maxPorts: 1,
  }
  const text = `${node['x-hermitbox-agent'].tokenPrefix}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`
  const signature = sign(algorithm, Buffer.from(text), privateKey).toString(
    'base64url',
  )
  return { token: `${text}.${signature}`, now }
}

test('sandboxToken verifies ML-DSA-65 tokens and refuses Ed25519, P-256 and other ML-DSA keys', () => {
  const mlDsa65 = generateKeyPairSync('ml-dsa-65')
  const spki = mlDsa65.publicKey
    .export({ format: 'der', type: 'spki' })
    .toString('base64url')
  const valid = makeSignedToken(mlDsa65.privateKey)
  expect(
    sandboxToken(valid.token, routeWithKey(spki), valid.now)?.sandbox,
  ).toBe('one')

  // Ed25519 SPKI and raw 32-byte JWK x keys are both refused.
  const ed25519 = generateKeyPairSync('ed25519')
  const edToken = makeSignedToken(ed25519.privateKey)
  const edSpki = ed25519.publicKey
    .export({ format: 'der', type: 'spki' })
    .toString('base64url')
  const edRaw = ed25519.publicKey.export({ format: 'jwk' }).x as string
  expect(
    sandboxToken(edToken.token, routeWithKey(edSpki), edToken.now),
  ).toBeUndefined()
  expect(
    sandboxToken(edToken.token, routeWithKey(edRaw), edToken.now),
  ).toBeUndefined()

  // ECDSA P-256 keys are refused.
  const p256 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const p256Token = makeSignedToken(p256.privateKey, 'sha256')
  const p256Spki = p256.publicKey
    .export({ format: 'der', type: 'spki' })
    .toString('base64url')
  expect(
    sandboxToken(p256Token.token, routeWithKey(p256Spki), p256Token.now),
  ).toBeUndefined()

  // Non-65 ML-DSA parameter sets are refused.
  for (const wrong of ['ml-dsa-44', 'ml-dsa-87'] as const) {
    const keypair = generateKeyPairSync(wrong)
    const token = makeSignedToken(keypair.privateKey)
    const wrongSpki = keypair.publicKey
      .export({ format: 'der', type: 'spki' })
      .toString('base64url')
    expect(
      sandboxToken(token.token, routeWithKey(wrongSpki), token.now),
    ).toBeUndefined()
  }
})
