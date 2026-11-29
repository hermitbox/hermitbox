// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinProject } from '../../templates/stacks/projects.ts'
import { withAlpineService } from '../../templates/stacks/services/alpine.ts'

test('the Alpine database starts before the original Go project with a verified musl runtime', () => {
  const original = builtinProject('go')
  if (!original) throw Error('Missing Go project')
  const plan = withAlpineService(original, 'postgres')
  const files: Record<string, string> = plan.files
  expect(plan.from).toBe(original.from)
  expect(plan.env.DATABASE_URL).toContain('127.0.0.1:5432')
  expect(plan.run).toContain('sh .hermitbox/services/bootstrap-alpine.sh')
  expect(files['.hermitbox/services/app.sh']).toBe(original.start)
  expect(files['.hermitbox/services/postgres-amd64.pin']).toContain(
    '-unknown-linux-musl.tar.gz',
  )
  expect(files['.hermitbox/services/postgres-arm64.pin']).toContain(
    '-unknown-linux-musl.tar.gz',
  )
})

test('the Alpine cache installs its musl payload and CLI for the original application', () => {
  const original = builtinProject('go')
  if (!original) throw new Error('Missing Go project')
  const plan = withAlpineService(original, 'redis')
  const files: Record<string, string> = plan.files
  expect(plan.env.REDIS_URL).toBe('redis://127.0.0.1:6379/0')
  expect(plan.start).toContain('/data/.hermitbox/services/start-redis.cjs')
  expect(files['.hermitbox/services/app.sh']).toBe(original.start)
  expect(files['.hermitbox/services/alpine-redis.json']).toContain('7.2.17')
  expect(files['.hermitbox/services/redis-cli']).toContain('$root/usr/lib')
  expect(plan.run.at(-1)).toContain('alpine-redis.cjs')
})
