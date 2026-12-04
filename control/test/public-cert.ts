// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Self-signed ECDSA P-384 test certificates for public-WebPKI and sandbox-TLS fixtures.
 *
 * Not for fleet mTLS identities: fleet certificates use ML-DSA-65 via `FleetCa`.
 */

import 'reflect-metadata'
import { webcrypto } from 'node:crypto'
import * as x509 from '@peculiar/x509'

x509.cryptoProvider.set(webcrypto as unknown as Crypto)

const PUBLIC_TEST_CERT_ALGORITHM = {
  name: 'ECDSA',
  namedCurve: 'P-384',
  hash: 'SHA-384',
} as const

export async function publicTestCert(
  hostname: string,
  options: { ip?: string } = {},
): Promise<{ certPem: string; keyPem: string }> {
  const keys = (await webcrypto.subtle.generateKey(
    PUBLIC_TEST_CERT_ALGORITHM,
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair
  const san: x509.JsonGeneralName[] = options.ip
    ? [{ type: 'ip', value: options.ip }]
    : [{ type: 'dns', value: hostname }]
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: '01',
    name: `CN=${hostname}`,
    notBefore: new Date(Date.now() - 60_000),
    notAfter: new Date(Date.now() + 86_400_000),
    signingAlgorithm: PUBLIC_TEST_CERT_ALGORITHM,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(
        x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyCertSign,
        true,
      ),
      new x509.ExtendedKeyUsageExtension(
        [x509.ExtendedKeyUsage.serverAuth],
        false,
      ),
      new x509.SubjectAlternativeNameExtension(san),
    ],
  })
  const pkcs8 = Buffer.from(
    await webcrypto.subtle.exportKey('pkcs8', keys.privateKey),
  ).toString('base64')
  return {
    certPem: cert.toString('pem'),
    keyPem: `-----BEGIN PRIVATE KEY-----\n${pkcs8.replace(/.{64}/g, '$&\n')}\n-----END PRIVATE KEY-----\n`,
  }
}
