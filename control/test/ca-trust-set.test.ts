// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Unit and live mTLS rotation tests for CaTrustSet: overlap acceptance, canonical DER-set digests,
 * expiry pruning, invalid CA rejection, and live BoringSSL handshakes across 3-phase CA rollover.
 */

import { describe, expect, test } from 'bun:test'
import { createHash, webcrypto, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createServer as createTlsServer, type TLSSocket } from 'node:tls'
import * as x509 from '@peculiar/x509'
import { CaTrustSet, controlPlaneName, FleetCa, nodeName } from '../src/ca.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { NodeClient, NodeUnreachable } from '../src/node-client.ts'
import { FLEET_TLS } from '../src/tls.ts'

describe('CaTrustSet', () => {
  test('builds canonical order-independent bundle digests, checks issuers, and prunes overlap expiry', async () => {
    const gen1 = await FleetCa.generate('test')
    const gen2 = await FleetCa.generate('test')
    const gen3 = await FleetCa.generate('test')
    const ca1 = await FleetCa.fromPem(gen1.certPem, gen1.keyPem)
    const ca2 = await FleetCa.fromPem(gen2.certPem, gen2.keyPem)
    const ca3 = await FleetCa.fromPem(gen3.certPem, gen3.keyPem)

    const now = new Date()
    const overlapUntil = new Date(now.getTime() + 30 * MINUTE_MS)
    const trust12 = CaTrustSet.from(ca1, `${ca2.pem}\n${ca2.pem}`, overlapUntil)
    const trust21 = CaTrustSet.from(ca2, ca1.pem, overlapUntil)

    expect(trust12.activeOverlap(now)).toHaveLength(1)
    expect(trust12.trustedPems(now)).toHaveLength(2)
    expect(trust12.bundleSha256(now)).toBe(trust21.bundleSha256(now))
    expect(trust12.bundleSha256(now)).not.toBe(
      CaTrustSet.from(ca1).bundleSha256(now),
    )

    // Canonical digest equals sha256(sorted lowercase hex DER sha256 joined by newline).
    const derHashes = [
      createHash('sha256')
        .update(new X509Certificate(ca1.pem).raw)
        .digest('hex'),
      createHash('sha256')
        .update(new X509Certificate(ca2.pem).raw)
        .digest('hex'),
    ].sort()
    expect(trust12.bundleSha256(now)).toBe(
      createHash('sha256').update(derHashes.join('\n')).digest('hex'),
    )

    const leaf1 = await ca1.identity('client-1', 'client', 7)
    const leaf2 = await ca2.identity('client-2', 'client', 7)
    const leaf3 = await ca3.identity('client-3', 'client', 7)
    const der1 = new X509Certificate(leaf1.certPem).raw
    const der2 = new X509Certificate(leaf2.certPem).raw
    const der3 = new X509Certificate(leaf3.certPem).raw

    expect(trust12.issuedByIssuing(der1)).toBe(true)
    expect(trust12.issuedByIssuing(der2)).toBe(false)
    expect(trust12.isTrustedIssuer(der1, now)).toBe(true)
    expect(trust12.isTrustedIssuer(der2, now)).toBe(true)
    expect(trust12.isTrustedIssuer(der3, now)).toBe(false)

    // Before expiry, nextExpiryMs is bounded; once overlapUntil is reached, overlap anchors drop.
    expect(trust12.nextExpiryMs(now)).toBeGreaterThan(0)
    const after = new Date(overlapUntil.getTime() + 1000)
    expect(trust12.activeOverlap(after)).toHaveLength(0)
    expect(trust12.trustedPems(after)).toEqual([ca1.pem])
    expect(trust12.isTrustedIssuer(der2, after)).toBe(false)
    expect(trust12.nextExpiryMs(after)).toBeNull()
    expect(CaTrustSet.from(ca1).nextExpiryMs(now)).toBeNull()
  })

  test('rejects non-PEM, non-CA leaf certificates, and non-ML-DSA-65 CAs in overlap bundles', async () => {
    const gen1 = await FleetCa.generate('test')
    const ca1 = await FleetCa.fromPem(gen1.certPem, gen1.keyPem)

    expect(() => CaTrustSet.from(ca1, 'not a pem certificate')).toThrow(
      'HERMITBOX_CA_TRUST_BUNDLE holds no PEM CERTIFICATE block',
    )

    // Leaf certificate instead of a CA certificate
    const leaf = await ca1.identity('not-a-ca', 'client', 7)
    expect(() => CaTrustSet.from(ca1, leaf.certPem)).toThrow(
      'HERMITBOX_CA_TRUST_BUNDLE certificates must be CA certificates',
    )

    // Classical ECDSA P-256 CA certificate must be rejected
    const ecdsaKeys = (await webcrypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair
    const ecdsaCa = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: '01',
      name: 'CN=classical-ca',
      notBefore: new Date(Date.now() - MINUTE_MS),
      notAfter: new Date(Date.now() + 60 * MINUTE_MS),
      signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
      keys: ecdsaKeys,
      extensions: [new x509.BasicConstraintsExtension(true, 0, true)],
    })
    expect(() => CaTrustSet.from(ca1, ecdsaCa.toString('pem'))).toThrow(
      'HERMITBOX_CA_TRUST_BUNDLE certificates must be ML-DSA-65 certificates',
    )
  })

  test('live mTLS handshakes allow zero-downtime CA rotation through NodeClient and TLS server', async () => {
    const g1 = await FleetCa.generate('test')
    const g2 = await FleetCa.generate('test')
    const ca1 = await FleetCa.fromPem(g1.certPem, g1.keyPem)
    const ca2 = await FleetCa.fromPem(g2.certPem, g2.keyPem)

    const nodeId = 'ca-rot-node'
    const server1 = await ca1.identity(nodeName(nodeId, 'test'), 'server', 7)
    const server2 = await ca2.identity(nodeName(nodeId, 'test'), 'server', 7)

    const clientId1 = await ca1.identity(controlPlaneName('test'), 'client', 7)
    const clientId2 = await ca2.identity(controlPlaneName('test'), 'client', 7)

    const trustInitial = CaTrustSet.from(ca1)
    const connections = new Set<TLSSocket>()
    const http = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    const server = createTlsServer(
      {
        ...FLEET_TLS,
        requestCert: true,
        rejectUnauthorized: true,
        ca: trustInitial.trustedPems(),
        cert: server1.certPem,
        key: server1.keyPem,
      },
      (socket) => {
        connections.add(socket)
        socket.once('close', () => connections.delete(socket))
        http.emit('connection', socket)
      },
    )
    server.listen(0, '127.0.0.1')
    if (!server.listening) await once(server, 'listening')
    const addr = server.address() as AddressInfo
    const node = { id: nodeId, apiAddress: `127.0.0.1:${addr.port}` }

    try {
      const client1 = new NodeClient(
        {
          caPem: trustInitial.trustedPems(),
          certPem: clientId1.certPem,
          keyPem: clientId1.keyPem,
        },
        'test',
      )
      const client2 = new NodeClient(
        {
          caPem: trustInitial.trustedPems(),
          certPem: clientId2.certPem,
          keyPem: clientId2.keyPem,
        },
        'test',
      )

      // Phase 1: CA1 only accepts client1 and refuses client2's CA2 client certificate.
      expect(await client1.call<{ ok: boolean }>(node, 'GET', '/ok')).toEqual({
        ok: true,
      })
      await expect(client2.call(node, 'POST', '/check')).rejects.toBeInstanceOf(
        NodeUnreachable,
      )

      // Phase 2a: overlap [CA1, CA2] accepts both clients before server switches leaf to CA2.
      const overlap = CaTrustSet.from(
        ca1,
        ca2.pem,
        new Date(Date.now() + 10 * MINUTE_MS),
      )
      server.setSecureContext({
        ...FLEET_TLS,
        ca: overlap.trustedPems(),
        cert: server1.certPem,
        key: server1.keyPem,
      })
      client1.rotate({
        caPem: overlap.trustedPems(),
        certPem: clientId1.certPem,
        keyPem: clientId1.keyPem,
      })
      client2.rotate({
        caPem: overlap.trustedPems(),
        certPem: clientId2.certPem,
        keyPem: clientId2.keyPem,
      })
      expect(await client1.call<{ ok: boolean }>(node, 'GET', '/ok')).toEqual({
        ok: true,
      })
      expect(await client2.call<{ ok: boolean }>(node, 'GET', '/ok')).toEqual({
        ok: true,
      })

      // Phase 2b: server switches leaf to CA2 while trusting [CA2, CA1]; both clients still work.
      const switched = CaTrustSet.from(
        ca2,
        ca1.pem,
        new Date(Date.now() + 10 * MINUTE_MS),
      )
      server.setSecureContext({
        ...FLEET_TLS,
        ca: switched.trustedPems(),
        cert: server2.certPem,
        key: server2.keyPem,
      })
      expect(await client1.call<{ ok: boolean }>(node, 'GET', '/ok')).toEqual({
        ok: true,
      })
      expect(await client2.call<{ ok: boolean }>(node, 'GET', '/ok')).toEqual({
        ok: true,
      })

      // Phase 3: overlap expires leaving CA2 only; client1 fails server client-cert verification,
      // stale CA1-only client trust fails server-cert verification with kind: 'tls', and client2 succeeds.
      const ca2Only = CaTrustSet.from(ca2)
      server.setSecureContext({
        ...FLEET_TLS,
        ca: ca2Only.trustedPems(),
        cert: server2.certPem,
        key: server2.keyPem,
      })
      for (const s of connections) s.destroy()
      client1.rotate({
        caPem: ca2Only.trustedPems(),
        certPem: clientId1.certPem,
        keyPem: clientId1.keyPem,
      })
      client2.rotate({
        caPem: ca2Only.trustedPems(),
        certPem: clientId2.certPem,
        keyPem: clientId2.keyPem,
      })
      const staleTrustClient = new NodeClient(
        {
          caPem: trustInitial.trustedPems(),
          certPem: clientId2.certPem,
          keyPem: clientId2.keyPem,
        },
        'test',
      )
      await expect(
        staleTrustClient.call(node, 'GET', '/ok'),
      ).rejects.toMatchObject({ kind: 'tls' })
      await expect(client1.call(node, 'POST', '/check')).rejects.toBeInstanceOf(
        NodeUnreachable,
      )
      expect(await client2.call<{ ok: boolean }>(node, 'GET', '/ok')).toEqual({
        ok: true,
      })

      expect(nodeName(nodeId, 'test')).toBe(`${nodeId}.nodes.test.fleet`)
    } finally {
      for (const s of connections) s.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
