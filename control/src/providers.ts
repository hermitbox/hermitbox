// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Provider composition only; scaling policy and durable request state live outside this directory.
 * Parts (`providers/`):
 * - `provider.ts`: host/shape/bootstrap contracts and sanitized errors.
 * - `client.ts`: one bounded HTTP attempt with no automatic mutation retry.
 * - `hetzner.ts`: server, network/firewall attachment and cloud-init.
 * - `boat.ts`: idempotent VM creation and checked private/systemd bootstrap.
 * - `manual.ts`: strict SSH on an explicitly owned host, never released.
 * - `fake.ts`: deterministic provider for tests.
 * - `private-network.ts`: the documented private IP classes.
 */
import { z } from 'zod'
import { BoatProvider } from './providers/boat.ts'
import { HetznerProvider } from './providers/hetzner.ts'
import { ManualProvider } from './providers/manual.ts'
import { type Provider, shapeSchema } from './providers/provider.ts'

export type { Bootstrap, Host, Provider, Shape } from './providers/provider.ts'
export function createProviders(
  env: Record<string, string | undefined>,
  deployment: string,
) {
  const providers = new Map<string, Provider>()
  const number = (name: string) =>
    z.number().int().positive().parse(Number(env[name]))
  if (env.HERMITBOX_HETZNER_TOKEN)
    providers.set(
      'hetzner',
      new HetznerProvider({
        token: env.HERMITBOX_HETZNER_TOKEN,
        deployment,
        network: number('HERMITBOX_HETZNER_NETWORK_ID'),
        firewall: number('HERMITBOX_HETZNER_FIREWALL_ID'),
        sshKeys: JSON.parse(env.HERMITBOX_HETZNER_SSH_KEYS ?? '[]') as string[],
        image: env.HERMITBOX_HETZNER_IMAGE ?? 'ubuntu-24.04',
      }),
    )
  if (env.HERMITBOX_BOAT_TOKEN)
    providers.set(
      'boat',
      new BoatProvider({
        token: env.HERMITBOX_BOAT_TOKEN,
        deployment,
        region: env.HERMITBOX_BOAT_REGION ?? 'boat',
        catalog: z
          .array(shapeSchema)
          .parse(JSON.parse(env.HERMITBOX_BOAT_SHAPES ?? '[]')),
        networkSetup: env.HERMITBOX_BOAT_NETWORK_SETUP ?? '',
        privateAddressCommand: env.HERMITBOX_BOAT_PRIVATE_ADDRESS_COMMAND ?? '',
      }),
    )
  if (env.HERMITBOX_MANUAL_ADDRESS)
    providers.set(
      'manual',
      new ManualProvider({
        address: env.HERMITBOX_MANUAL_ADDRESS,
        ...(env.HERMITBOX_MANUAL_SSH_ADDRESS
          ? { sshAddress: env.HERMITBOX_MANUAL_SSH_ADDRESS }
          : {}),
        region: env.HERMITBOX_MANUAL_REGION ?? 'default',
        shape: shapeSchema.parse(
          JSON.parse(env.HERMITBOX_MANUAL_SHAPE ?? '{}'),
        ),
        keyPath: env.HERMITBOX_MANUAL_SSH_KEY,
        user: env.HERMITBOX_MANUAL_SSH_USER,
        ...(env.HERMITBOX_MANUAL_SSH_PORT
          ? { port: number('HERMITBOX_MANUAL_SSH_PORT') }
          : {}),
      }),
    )
  return providers
}
