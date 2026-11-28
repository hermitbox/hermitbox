// SPDX-License-Identifier: AGPL-3.0-only
/** Run the real private and public listeners on a dedicated PostgreSQL database. */
import { FleetCa } from '../src/ca.ts'
import { loadConfig } from '../src/config.ts'
import { startControl } from '../src/main.ts'
import { freshDatabase } from './nodes.ts'

type RunningControl = Awaited<ReturnType<typeof startControl>>
export const operatorToken = 'operator-token-for-control-metrics-test-fixture'
export const apiKey = 'sandbox-api-test-key-for-control-metrics'

export async function withControl(
  run: (control: RunningControl) => Promise<void>,
  tracesEndpoint?: string,
  auditRetentionDays?: string,
) {
  const fresh = await freshDatabase()
  let control: RunningControl | undefined
  try {
    const ca = await FleetCa.generate('metrics')
    control = await startControl({
      ...loadConfig({
        DATABASE_URL: fresh.url,
        HERMITBOX_AUDIT_RETENTION_DAYS: auditRetentionDays,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: tracesEndpoint,
        HERMITBOX_DEPLOYMENT: 'metrics',
        HERMITBOX_CA_CERT: ca.certPem,
        HERMITBOX_CA_KEY: ca.keyPem,
        HERMITBOX_OPERATOR_TOKEN: operatorToken,
        HERMITBOX_BOOTSTRAP_API_KEY: apiKey,
        S3_ENDPOINT: 'http://127.0.0.1:9000',
        S3_BUCKET: 'test',
        S3_ACCESS_KEY: 'test',
        S3_SECRET_KEY: 'test',
      }),
      nodeListen: '127.0.0.1:0',
      operatorListen: '127.0.0.1:0',
      apiListen: '127.0.0.1:0',
    })
    await run(control)
  } finally {
    await control?.stop()
    await fresh.drop()
  }
}
