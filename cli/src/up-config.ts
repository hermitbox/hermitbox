// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Generate one-box credentials in root-only unit environments; retain them unchanged on later runs. */

import { randomBytes } from 'node:crypto'

import { join } from 'node:path'
import { generateArchiveKey } from '../../control/src/archive-keys.ts'
import { FleetCa } from '../../control/src/ca.ts'
import type { Guarantee } from '../../control/src/guarantees.ts'
import { newSecretKey } from '../../control/src/sealed-secrets.ts'
import { FLEET_HERMITBOXD_BIN } from './up-assets.ts'
import { readEnvironment, writeEnvironment } from './up-files.ts'

const secret = () => randomBytes(32).toString('hex')
// AWS IAM credential format: 20-character access id and 40-character secret; S3-compatible stores accept these.
const S3_ACCESS_RANDOM_BYTES = 10
const S3_SECRET_RANDOM_BYTES = 20
export async function configurations(
  domain: string,
  folder = '/etc/hermitbox',
  apiTls = false,
) {
  const control = readEnvironment(join(folder, 'control.env'))
  const fresh = !control.HERMITBOX_CA_KEY
  if (fresh) {
    const ca = await FleetCa.generate('hermitbox'),
      password = secret(),
      access = randomBytes(S3_ACCESS_RANDOM_BYTES).toString('hex'),
      storeSecret = randomBytes(S3_SECRET_RANDOM_BYTES).toString('hex')
    Object.assign(control, {
      DATABASE_URL: `postgres://hermitbox:${password}@127.0.0.1:5432/hermitbox`,
      HERMITBOX_DEPLOYMENT: 'hermitbox',
      HERMITBOX_CA_CERT: ca.certPem.replaceAll('\n', '\\n'),
      HERMITBOX_CA_KEY: ca.keyPem.replaceAll('\n', '\\n'),
      HERMITBOX_OPERATOR_TOKEN: secret(),
      HERMITBOX_PROVIDER_SEAL_KEY: secret(),
      HERMITBOX_EDGE_TOKEN: secret(),
      HERMITBOX_BOOTSTRAP_API_KEY: `hermitbox_${randomBytes(32).toString('base64url')}`,
      HERMITBOX_API_LISTEN: '127.0.0.1:8082',
      HERMITBOX_OPERATOR_LISTEN: '127.0.0.1:8081',
      HERMITBOX_NODE_LISTEN: '127.0.0.1:8443',
      HERMITBOX_ENDPOINT_HOSTS: '127.0.0.1,localhost',
      HERMITBOX_HERMITBOXD_BIN: FLEET_HERMITBOXD_BIN,
      HERMITBOX_ASSET_DIR: '/opt/hermitbox/control',
      S3_ENDPOINT: 'http://127.0.0.1:9000',
      S3_BUCKET: 'hermitbox-snapshots',
      S3_ACCESS_KEY: access,
      S3_SECRET_KEY: storeSecret,
    })
    writeEnvironment(join(folder, 'postgres.env'), {
      POSTGRES_USER: 'hermitbox',
      POSTGRES_DB: 'hermitbox',
      POSTGRES_PASSWORD: password,
      POSTGRES_INITDB_ARGS: '--auth-host=scram-sha-256',
    })
    writeEnvironment(join(folder, 'store.env'), {
      RUSTFS_ACCESS_KEY: access,
      RUSTFS_SECRET_KEY: storeSecret,
      RUSTFS_CONSOLE_ENABLE: 'false',
    })
  }
  // Sandbox secrets and PQ archive keys; an install made before either gets one once, kept after.
  control.HERMITBOX_SECRET_KEYS ??= newSecretKey()
  control.HERMITBOX_ARCHIVE_KEYS ??= await generateArchiveKey()
  if (
    !control.HERMITBOX_HERMITBOXD_BIN ||
    control.HERMITBOX_HERMITBOXD_BIN === '/usr/local/bin/hermitboxd'
  )
    control.HERMITBOX_HERMITBOXD_BIN = FLEET_HERMITBOXD_BIN
  control.HERMITBOX_PUBLIC_DOMAIN = domain
  const require: Guarantee[] = [
    'private-network',
    'private-pids',
    'memory-limit',
    'cpu-limit',
  ]
  control.HERMITBOX_REQUIRE = [
    ...new Set([
      ...require,
      ...(control.HERMITBOX_REQUIRE ?? process.env.HERMITBOX_REQUIRE ?? '')
        .split(',')
        .filter(Boolean),
    ]),
  ].join(',')
  if (apiTls) {
    control.HERMITBOX_PUBLIC_URL = `https://${domain}`
    control.HERMITBOX_MANAGED_API_TLS = '1'
  } else if (domain === 'localhost')
    control.HERMITBOX_PUBLIC_URL ??= 'http://127.0.0.1:7331'
  const changed = writeEnvironment(join(folder, 'control.env'), control)
  const edgeChanged = writeEnvironment(join(folder, 'edge.env'), {
    HERMITBOX_CONTROL_URL: 'http://127.0.0.1:8082',
    HERMITBOX_EDGE_TOKEN: control.HERMITBOX_EDGE_TOKEN as string,
    HERMITBOX_EDGE_HOST: '0.0.0.0',
    HERMITBOX_EDGE_METRICS_HOST: '127.0.0.1',
    ...(apiTls
      ? {
          HERMITBOX_PUBLIC_URL: control.HERMITBOX_PUBLIC_URL as string,
          HERMITBOX_MANAGED_API_TLS: '1',
        }
      : control.HERMITBOX_PUBLIC_URL
        ? {
            HERMITBOX_PUBLIC_URL: control.HERMITBOX_PUBLIC_URL,
            HERMITBOX_EDGE_HTTP_ONLY: '1',
            HERMITBOX_EDGE_HTTP_PORT: new URL(control.HERMITBOX_PUBLIC_URL)
              .port,
            HERMITBOX_EDGE_HOST: '127.0.0.1',
          }
        : {}),
  })
  return { control, changed, edgeChanged, fresh }
}
