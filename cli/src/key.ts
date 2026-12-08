// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

import { operatorAccess } from './operator-access.ts'
/** Operator-authenticated key administration; only create prints a raw key. */
import { flags } from './sandbox.ts'

/** The verbs and flags `key` reads. */
export const KEY_VERBS = ['create', 'ls', 'revoke'] as const
export const KEY_FLAGS = ['--project', '--name'] as const
const flag = flags(KEY_FLAGS)
export async function key(args: string[]) {
  const [verb = 'ls', id] = args
  const { base, token } = operatorAccess()
  const body =
    verb === 'create'
      ? {
          name: flag.value(args, '--name') ?? 'Key',
          project: flag.value(args, '--project'),
        }
      : undefined
  if (
    !(KEY_VERBS as readonly string[]).includes(verb) ||
    (verb === 'revoke' && !id)
  )
    throw new Error(
      'Usage: hermitbox key create --project <project-id> [--name <name>] | ls [--project <project-id>] | revoke <key-id>',
    )
  const response = await fetch(
    `${base}/fleet/v1/keys${verb === 'revoke' ? `/${encodeURIComponent(id ?? '')}` : ''}${flag.value(args, '--project') ? `?${new URLSearchParams({ project: flag.value(args, '--project') as string })}` : ''}`,
    {
      method: verb === 'create' ? 'POST' : verb === 'revoke' ? 'DELETE' : 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
  )
  if (!response.ok) throw new Error(`Key request refused: ${response.status}`)
  return response.json()
}
