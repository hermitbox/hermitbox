// SPDX-License-Identifier: Apache-2.0
/** Run fork-local services with the application's own musl ABI and an isolated Node supervisor. */
import application from './application.cjs' with { type: 'text' }
import download from './alpine-download.cjs' with { type: 'text' }
import runtime from './package-runtime.cjs' with { type: 'text' }
import wgetAmd64 from './alpine-wget-amd64.txt' with { type: 'text' }
import wgetArm64 from './alpine-wget-arm64.txt' with { type: 'text' }
import bootstrap from './alpine-bootstrap.sh' with { type: 'text' }
import identity from './alpine-identity.cjs' with { type: 'text' }
import inputs from './alpine-inputs.json'
import prepareRedis from './alpine-redis.cjs' with { type: 'text' }
import redisPins from './alpine-redis.json'
import redisCli from './redis-cli.sh.txt' with { type: 'text' }
import redis from './start-redis.cjs' with { type: 'text' }
import preparePostgres from './alpine-postgres.sh' with { type: 'text' }
import type { ServiceProject } from './base.ts'
import userIdentity from './bookworm-user.cjs' with { type: 'text' }
import postgres from './start-postgres.cjs' with { type: 'text' }
import baseUser from './service-user.cjs' with { type: 'text' }

const directory = '.hermitbox/services'
const supervisor = '/data/.hermitbox/services/runtime/node'

export function alpineServiceEntrypoint(service: 'postgres' | 'redis') {
  return [supervisor, `/data/${directory}/start-${service}.cjs`]
}

export function withAlpineService<T extends ServiceProject>(plan: T, service: 'postgres' | 'redis') {
  const entrypoint = alpineServiceEntrypoint(service)
  const files: Record<string, string> = {}
  for (const [name, input] of Object.entries(inputs)) {
    files[`${directory}/${name}.pin`] = `${input.url} ${input.sha256}\n`
  }
  if (service === 'postgres') {
    files[`${directory}/prepare-postgres.sh`] = preparePostgres
    files[`${directory}/start-postgres.cjs`] = postgres
  } else {
    files[`${directory}/alpine-redis.json`] = JSON.stringify(redisPins)
    files[`${directory}/alpine-redis.cjs`] = prepareRedis
    files[`${directory}/start-redis.cjs`] = redis
    files[`${directory}/redis-cli`] = redisCli
  }
  const prepare = service === 'postgres'
    ? 'sh .hermitbox/services/prepare-postgres.sh'
    : `chmod 755 .hermitbox/services/redis-cli && ${supervisor} --use-env-proxy --use-system-ca .hermitbox/services/alpine-redis.cjs`
  const serviceEnv: Record<string, string> = service === 'postgres'
    ? { DATABASE_URL: 'postgresql://hermitbox@127.0.0.1:5432/postgres' }
    : { REDIS_URL: 'redis://127.0.0.1:6379/0' }
  return {
    ...plan,
    name: `${plan.name}+${service}`,
    env: { ...plan.env, ...serviceEnv },
    files: {
      ...plan.files,
      ...files,
      '.hermitbox/services/application.cjs': application,
      '.hermitbox/services/app.sh': plan.start,
      '.hermitbox/services/bootstrap-alpine.sh': bootstrap,
      '.hermitbox/services/wget-amd64.pins': wgetAmd64,
      '.hermitbox/services/wget-arm64.pins': wgetArm64,
      '.hermitbox/services/download.cjs': download,
      '.hermitbox/services/package-runtime.cjs': runtime,
      '.hermitbox/services/base-service-user.cjs': baseUser,
      '.hermitbox/services/common-service-user.cjs': userIdentity,
      '.hermitbox/services/service-user.cjs': identity,
    },
    run: [...plan.run, 'sh .hermitbox/services/bootstrap-alpine.sh', prepare],
    start: `exec ${entrypoint.join(' ')} sh /data/.hermitbox/services/app.sh`,
  }
}
