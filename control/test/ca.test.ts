// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/** ca test behavior and its local regression coverage. */

import 'reflect-metadata'
import { describe, expect, test } from 'bun:test'
import { webcrypto } from 'node:crypto'
import * as x509 from '@peculiar/x509'
import {
  controlPlaneName,
  endpointName,
  FLEET_CERT_ALGORITHM,
  FleetCa,
  isClientCertFor,
  nodeName,
  pemSha256,
} from '../src/ca.ts'

async function csr(
  alg: Algorithm | EcdsaParams = FLEET_CERT_ALGORITHM,
): Promise<string> {
  const keys = (await webcrypto.subtle.generateKey(alg, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  const request = await x509.Pkcs10CertificateRequestGenerator.create({
    name: 'CN=whatever-the-node-says',
    keys,
    signingAlgorithm: alg,
  })
  return request.toString('pem')
}

async function freshCa(deployment = 'test'): Promise<FleetCa> {
  const { certPem, keyPem } = await FleetCa.generate(deployment)
  return FleetCa.fromPem(certPem, keyPem)
}

describe('the fleet CA', () => {
  test('issues a node two certificates for its own key, under a name the control plane chooses', async () => {
    const ca = await freshCa()
    const issued = await ca.issueForNode(await csr(), 'node-1', 'test', 30)
    const server = new x509.X509Certificate(issued.server.certPem)
    const client = new x509.X509Certificate(issued.client.certPem)
    expect(server.subject).toBe(`CN=${nodeName('node-1', 'test')}`)
    expect(server.publicKey.algorithm.name).toBe('ML-DSA-65')
    expect(server.signatureAlgorithm.name).toBe('ML-DSA-65')
    expect(
      await server.verify({
        publicKey: ca.cert.publicKey,
        signatureOnly: true,
      }),
    ).toBe(true)
    expect(server.publicKey.rawData).toEqual(client.publicKey.rawData)
    expect(
      isClientCertFor(Buffer.from(client.rawData), nodeName('node-1', 'test')),
    ).toBe(true)
    expect(
      isClientCertFor(Buffer.from(server.rawData), nodeName('node-1', 'test')),
    ).toBe(false)
    expect(
      isClientCertFor(Buffer.from(client.rawData), nodeName('node-2', 'test')),
    ).toBe(false)
    expect(issued.client.sha256).toBe(pemSha256(issued.client.certPem))
  })

  test('refuses classical and non-65 ML-DSA CA certificates and CSRs', async () => {
    const ca = await freshCa()
    const refusedAlgs = [
      { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' },
      { name: 'ECDSA', namedCurve: 'P-384', hash: 'SHA-384' },
      { name: 'Ed25519' },
      { name: 'ML-DSA-44' },
      { name: 'ML-DSA-87' },
    ] as const
    for (const alg of refusedAlgs) {
      await expect(
        ca.issueForNode(await csr(alg), 'node-bad', 'test', 30),
      ).rejects.toThrow('ML-DSA-65')
      const keys = (await webcrypto.subtle.generateKey(alg, true, [
        'sign',
        'verify',
      ])) as CryptoKeyPair
      const cert = await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: '01',
        name: 'CN=Legacy CA',
        notBefore: new Date(Date.now() - 60_000),
        notAfter: new Date(Date.now() + 86_400_000),
        signingAlgorithm: alg,
        keys,
      })
      const pkcs8 = Buffer.from(
        await webcrypto.subtle.exportKey('pkcs8', keys.privateKey),
      ).toString('base64')
      const keyPem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.replace(/.{64}/g, '$&\n')}\n-----END PRIVATE KEY-----\n`
      await expect(
        FleetCa.fromPem(cert.toString('pem'), keyPem),
      ).rejects.toThrow('ML-DSA-65')
    }
  })

  test('refuses a request not signed by its own key', async () => {
    const ca = await freshCa()
    const good = await csr()
    // The request's last byte, inside its signature, flipped.
    const bytes = Buffer.from(
      good.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''),
      'base64',
    )
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0x01
    const tampered = `-----BEGIN CERTIFICATE REQUEST-----\n${bytes.toString('base64')}\n-----END CERTIFICATE REQUEST-----\n`
    await expect(ca.issueForNode(tampered, 'n', 'test', 30)).rejects.toThrow()
  })

  test('comes back the same from the PEMs configuration holds, and refuses a key that is not its own', async () => {
    const { certPem, keyPem } = await FleetCa.generate('test')
    const ca = await FleetCa.fromPem(certPem, keyPem)
    const id = await ca.identity(controlPlaneName('test'), 'client', 1)
    const parsed = await FleetCa.fromPem(certPem, keyPem)
    expect(
      await new x509.X509Certificate(id.certPem).verify({
        publicKey: parsed.cert.publicKey,
        signatureOnly: true,
      }),
    ).toBe(true)
    const other = await FleetCa.generate('other')
    await expect(FleetCa.fromPem(certPem, other.keyPem)).rejects.toThrow(
      'is not the key',
    )
  })

  test('names the node endpoint by the addresses nodes dial it by', async () => {
    const ca = await freshCa()
    const endpoint = await ca.identity(endpointName('test'), 'server', 7, {
      ips: ['10.0.0.1'],
      dns: ['fleet.internal'],
    })
    const names = new x509.X509Certificate(endpoint.certPem).getExtension(
      x509.SubjectAlternativeNameExtension,
    )
    const values = names?.names.toJSON().map((n) => n.value)
    expect(values).toEqual([endpointName('test'), 'fleet.internal', '10.0.0.1'])
  })
})
