// SPDX-License-Identifier: Apache-2.0
/** A service must run on the libc and architecture of the project's pinned image. */
import { rootCertificates } from 'node:tls'
import images from '../native/images.json'
import { NODE_PROJECT_IMAGE } from '../node-project.ts'
import { PYTHON_PROJECT_IMAGE } from '../python/project.ts'
import { alpineServiceEntrypoint, withAlpineService } from './alpine.ts'
import type { ServiceProject } from './base.ts'
import { bookwormServiceEntrypoint, withBookwormService } from './bookworm.ts'
import { postgresEntrypoint, withPostgres } from './postgres.ts'
import { redisEntrypoint, withRedis } from './redis.ts'

const bookwormImages = new Set<string>([PYTHON_PROJECT_IMAGE, images.rails, images.llama, images.desktop])
const alpineImages = new Set<string>([images.go, images.ruby, images.php, images.rust, images.java, images.dotnet, images.elixir])

export function composeStackService<T extends ServiceProject & { from: string }>(base: T, service: 'postgres' | 'redis') {
  if (base.from === NODE_PROJECT_IMAGE)
    return service === 'postgres'
      ? { plan: withPostgres(base), entrypoint: postgresEntrypoint }
      : { plan: withRedis(base), entrypoint: redisEntrypoint }
  if (bookwormImages.has(base.from)) {
    const certificates = base.from === images.desktop ? '/data/.hermitbox/services/roots.pem' : undefined
    const plan = withBookwormService(base, service, certificates)
    if (certificates) {
      const files: Record<string, string> = plan.files
      files['.hermitbox/services/roots.pem'] = rootCertificates.join('\n') + '\n'
    }
    return { plan, entrypoint: bookwormServiceEntrypoint(service) }
  }
  if (alpineImages.has(base.from))
    return { plan: withAlpineService(base, service), entrypoint: alpineServiceEntrypoint(service) }
}
