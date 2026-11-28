// SPDX-License-Identifier: Apache-2.0
/** Compose the pinned Redis server with the project's warm snapshot. */
import application from './application.cjs' with { type: 'text' }
import type { ServiceProject } from './base.ts'
import packageRuntime from './package-runtime.cjs' with { type: 'text' }
import prepare from './prepare-redis.cjs' with { type: 'text' }
import redisCli from './redis-cli.sh.txt' with { type: 'text' }
import packages from './redis-packages.json'
import serviceUser from './service-user.cjs' with { type: 'text' }
import start from './start-redis.cjs' with { type: 'text' }

export const redisEntrypoint = ['node', '/data/.hermitbox/services/start-redis.cjs']
export function withRedis<T extends ServiceProject>(plan: T, node = 'node') {
  return {
    ...plan,
    name: `${plan.name}+redis`,
    env: { ...plan.env, REDIS_URL: 'redis://127.0.0.1:6379/0' },
    files: {
      ...plan.files,
      '.hermitbox/services/package-runtime.cjs': packageRuntime,
      '.hermitbox/services/service-user.cjs': serviceUser,
      '.hermitbox/services/redis-packages.json': JSON.stringify(packages),
      '.hermitbox/services/prepare-redis.cjs': prepare,
      '.hermitbox/services/start-redis.cjs': start,
      '.hermitbox/services/redis-cli': redisCli,
      '.hermitbox/services/application.cjs': application,
      '.hermitbox/services/app.sh': plan.start,
    },
    run: [...plan.run, `${node} --use-env-proxy --use-system-ca .hermitbox/services/prepare-redis.cjs`],
    start: `exec ${node} ${redisEntrypoint[1]} sh /data/.hermitbox/services/app.sh`,
  }
}
