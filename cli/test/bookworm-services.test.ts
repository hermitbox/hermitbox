// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { pythonProject } from '../../templates/stacks/python/project.ts'
import {
  bookwormServiceEntrypoint,
  withBookwormService,
} from '../../templates/stacks/services/bookworm.ts'

for (const service of ['postgres', 'redis'] as const) {
  test(`Python Bookworm forks warm and start their private ${service} service`, () => {
    const base = pythonProject('flask')
    if (!base) throw new Error('Missing Flask project')
    const plan = withBookwormService(base, service)
    const entrypoint = bookwormServiceEntrypoint(service)
    expect(plan.from).toBe(base.from)
    expect(plan.run.slice(0, base.run.length)).toEqual(base.run)
    expect(plan.run[base.run.length]).toContain('bootstrap-bookworm.sh')
    expect(plan.start).toBe(
      `exec ${entrypoint.join(' ')} sh /data/.hermitbox/services/app.sh`,
    )
    expect(entrypoint[0]).toBe('/data/.hermitbox/services/runtime/node')
    expect(plan.files['.hermitbox/services/app.sh']).toBe(base.start)
    expect(plan.env).toHaveProperty(
      service === 'postgres' ? 'DATABASE_URL' : 'REDIS_URL',
      service === 'postgres'
        ? 'postgresql://hermitbox@127.0.0.1:5432/postgres'
        : 'redis://127.0.0.1:6379/0',
    )
    expect(plan.preview).toEqual(base.preview)
  })
}

test('a base without system certificates can supply its verified trust bundle for preparation', () => {
  const base = pythonProject('python')
  if (!base) throw new Error('Missing Python project')
  const plan = withBookwormService(base, 'redis', '/data/public-roots.pem')
  expect(plan.files['.hermitbox/services/certificate-path']).toBe(
    '/data/public-roots.pem\n',
  )
  expect(plan.env).not.toHaveProperty('SSL_CERT_FILE')
})
