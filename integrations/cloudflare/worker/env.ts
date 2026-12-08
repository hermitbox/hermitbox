// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Worker binding contract shared by the Cloudflare Worker entrypoint,
 * `HermitboxControl` Durable Object, and `HermitboxContainer` Container object.
 * Does not implement request routing or container lifecycle methods.
 */

import type { DirectoryBackup } from '@cloudflare/sandbox'
import type { CloudflareInstanceTypeName } from '../src/capabilities.ts'

export type DirectoryBackupGatewayBinding = ConstructorParameters<
  typeof DirectoryBackup
>[1]

export interface CloudflareWorkerEnv<
  TControl extends Rpc.DurableObjectBranded | undefined = undefined,
  TContainer extends Rpc.DurableObjectBranded | undefined = undefined,
> {
  HERMITBOX_CONTROL: DurableObjectNamespace<TControl>
  HERMITBOX_CONTAINER: DurableObjectNamespace<TContainer>
  SNAPSHOTS?: R2Bucket
  DIRECTORY_BACKUP_GATEWAY?: DirectoryBackupGatewayBinding
  HERMITBOX_API_KEY: string
  HERMITBOX_TOKEN_SECRET?: string
  HERMITBOX_PROJECT?: string
  HERMITBOX_EDGE_DOMAIN?: string
  HERMITBOX_PUBLIC_ORIGIN?: string
  HERMITBOX_CONTAINER_IMAGES?: string
  HERMITBOX_CONTAINER_IMAGE_ALIASES?: string
  HERMITBOX_INSTANCE_TYPE?: CloudflareInstanceTypeName
  HERMITBOX_SCHEDULING_POLICY?: 'default' | 'durable_object'
}

export function tokenSecretFor<
  TControl extends Rpc.DurableObjectBranded | undefined,
  TContainer extends Rpc.DurableObjectBranded | undefined,
>(env: CloudflareWorkerEnv<TControl, TContainer>): string {
  return env.HERMITBOX_TOKEN_SECRET ?? env.HERMITBOX_API_KEY
}
