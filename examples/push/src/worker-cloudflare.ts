// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Cloudflare Containers preset entrypoint for `examples/push`. Exports the same
 * public Git remote and visitor-preview `fetch` handler (`worker.ts`) together
 * with bundled `HermitboxControl` and `HermitboxContainer` Durable Objects and
 * Cloudflare Container gateways, so the entire demo runs with only a Cloudflare
 * account and no Linux server.
 *
 * It is not for exposing `/v1/*` or `/_sandboxes/*` publicly: only internal
 * bindings via `backend.ts` talk to `HermitboxControl` and `HermitboxContainer`.
 */

import {
  HermitboxContainer as BaseContainer,
  HermitboxControl as BaseControl,
  ContainerProxy,
  DirectoryBackupGateway,
  S3Gateway,
} from '../../../integrations/cloudflare/worker/index.ts'
import images from '../../../templates/coding-agents/images.json'
import {
  type BackendEnv,
  deriveInternalCredentials,
  INTERNAL_ORIGIN,
} from './backend.ts'
import worker, { Gate, Remote } from './worker.ts'

export { ContainerProxy, DirectoryBackupGateway, Gate, Remote, S3Gateway }

const PUSH_IMAGE_ALIASES = JSON.stringify({
  [images.node]: 'preview',
  [images.python]: 'preview',
})

type ControlEnv = ConstructorParameters<typeof BaseControl>[1]
type ContainerEnv = ConstructorParameters<typeof BaseContainer>[1]

export class HermitboxControl extends BaseControl {
  protected override async resolveEnvOverrides() {
    const rawEnv = this.env as ControlEnv & BackendEnv
    const creds = await deriveInternalCredentials(rawEnv)
    return {
      HERMITBOX_API_KEY: creds.apiKey,
      HERMITBOX_TOKEN_SECRET: creds.tokenSecret,
      HERMITBOX_PUBLIC_ORIGIN: INTERNAL_ORIGIN,
      HERMITBOX_CONTAINER_IMAGE_ALIASES:
        rawEnv.HERMITBOX_CONTAINER_IMAGE_ALIASES ?? PUSH_IMAGE_ALIASES,
    }
  }
}

export class HermitboxContainer extends BaseContainer {
  protected override async resolveTokenSecret(): Promise<string> {
    const creds = await deriveInternalCredentials(
      this.env as ContainerEnv & BackendEnv,
    )
    return creds.tokenSecret
  }
}

export default worker
