// SPDX-License-Identifier: Apache-2.0
/** Attach the release's PostgreSQL build to the project's private, persistent sandbox data. */
import application from './application.cjs' with { type: 'text' }
import pins from '../../../deploy/postgresql.json'
import type { ServiceProject } from './base.ts'
import packageRuntime from './package-runtime.cjs' with { type: 'text' }
import serviceUser from './service-user.cjs' with { type: 'text' }
import libraries from './postgres-libraries.json'
import prepare from './prepare-postgres.cjs' with { type: 'text' }
import start from './start-postgres.cjs' with { type: 'text' }

export const postgresEntrypoint = ['node', '/data/.hermitbox/services/start.cjs']

export function withPostgres<T extends ServiceProject>(plan: T, node = 'node') {
  return {
    ...plan,
    name: `${plan.name}+postgres`,
    env: { ...plan.env, DATABASE_URL: 'postgresql://hermitbox@127.0.0.1:5432/postgres' },
    files: {
      ...plan.files,
      '.hermitbox/services/pins.json': JSON.stringify(pins),
      '.hermitbox/services/libraries.json': JSON.stringify(libraries),
      '.hermitbox/services/prepare.cjs': prepare,
      '.hermitbox/services/package-runtime.cjs': packageRuntime,
      '.hermitbox/services/service-user.cjs': serviceUser,
      '.hermitbox/services/start.cjs': start,
      '.hermitbox/services/application.cjs': application,
      '.hermitbox/services/app.sh': plan.start,
    },
    run: [...plan.run, `${node} --use-env-proxy --use-system-ca .hermitbox/services/prepare.cjs`],
    start: `exec ${node} ${postgresEntrypoint[1]} sh /data/.hermitbox/services/app.sh`,
  }
}
