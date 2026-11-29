// SPDX-License-Identifier: AGPL-3.0-only
/** Upgrade an authenticated local bundle while retaining database and sandbox state. */
import { flags } from './sandbox.ts'
import { upLocal } from './up-local.ts'
import { selectPreset, UPGRADE_FLAGS } from './up-preset.ts'

const flag = flags(UPGRADE_FLAGS)

export async function upgrade(args: string[]) {
  const preset = selectPreset(flag.value(args, '--preset'))
  if (preset !== 'user' && preset !== 'container')
    throw new Error(
      'For a server upgrade, run hermitbox up --preset server; local bundle upgrades serve user and container presets',
    )
  return await upLocal(args, preset, true)
}
