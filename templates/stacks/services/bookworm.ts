// SPDX-License-Identifier: Apache-2.0
/** Use the same service recipes on Debian projects that do not have the Node supervisor in PATH. */
import { stackArchive } from '../archive-inputs.ts'
import type { ServiceProject } from './base.ts'
import nss from './bookworm-nss.json'
import identity from './bookworm-user.cjs' with { type: 'text' }
import bootstrap from './bootstrap-bookworm.sh' with { type: 'text' }
import { postgresEntrypoint, withPostgres } from './postgres.ts'
import { redisEntrypoint, withRedis } from './redis.ts'
import baseUser from './service-user.cjs' with { type: 'text' }

const node = '/data/.hermitbox/services/runtime/node'
type Service = 'postgres' | 'redis'

export function bookwormServiceEntrypoint(service: Service) {
  return [node, (service === 'postgres' ? postgresEntrypoint : redisEntrypoint)[1]]
}

function pin(input: { url: string; sha256: string }) {
  return `${input.url} ${input.sha256}\n`
}

export function withBookwormService<T extends ServiceProject>(plan: T, service: Service, certificates?: string) {
  const inputs = stackArchive('node')
  const prepared = {
    ...plan,
    files: {
      ...plan.files,
      '.hermitbox/services/bootstrap-bookworm.sh': bootstrap,
      ...(certificates ? { '.hermitbox/services/certificate-path': certificates + '\n' } : {}),
      '.hermitbox/services/node-amd64.pin': pin(inputs.x64),
      '.hermitbox/services/node-arm64.pin': pin(inputs.arm64),
      ...(service === 'postgres' ? {
        '.hermitbox/services/nss-amd64.pin': pin(nss.amd64),
        '.hermitbox/services/nss-arm64.pin': pin(nss.arm64),
      } : {}),
    },
    run: [...plan.run, 'sh .hermitbox/services/bootstrap-bookworm.sh'],
  }
  const composed = service === 'postgres' ? withPostgres(prepared, node) : withRedis(prepared, node)
  return {
    ...composed,
    files: {
      ...composed.files,
      '.hermitbox/services/base-service-user.cjs': baseUser,
      '.hermitbox/services/service-user.cjs': identity,
    },
  }
}
