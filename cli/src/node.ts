// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/** Operator node commands and locally authenticated host joining; no provider credentials. */

import { joinHost, joinTokenFromEnvironment } from './join.ts'
import { flags } from './sandbox.ts'

/** The verbs `node` answers. */
export const NODE_VERBS = [
  'join',
  'ls',
  'get',
  'summary',
  'events',
  'token',
  'shapes',
  'acquire',
  'acquisition',
  'cancel-acquisition',
  'drain',
  'undrain',
  'retire',
  'release',
  'lost',
  'reinstate',
  'clear-quarantine',
] as const
/** The flags the fleet verbs read. */
export const NODE_FLAGS = [
  '--provider',
  '--shape',
  '--idempotency-key',
  '--node',
  '--fenced-by',
  '--reason',
  '--force',
] as const
/** The flags `node join` passes on: the verified bootstrap takes `--verify-only` first, and
 * `hermitboxd join` the rest. */
export const JOIN_FLAGS = [
  '--verify-only',
  '--allow-image',
  '--address',
  '--no-start',
] as const
const flag = flags(NODE_FLAGS)
const usage = (line: string) => new Error(`Usage: hermitbox node ${line}`)

export async function node(args: string[]): Promise<unknown> {
  const [given = 'ls', id, ...rest] = args
  // Typed so that every case below is in `NODE_VERBS`; an unknown verb reaches `default`.
  const verb = given as (typeof NODE_VERBS)[number]
  if (verb === 'join')
    return await joinHost(joinTokenFromEnvironment(), { args: args.slice(1) })
  const base = process.env.HERMITBOX_OPERATOR_API ?? 'http://127.0.0.1:8081'
  const token = process.env.HERMITBOX_OPERATOR_TOKEN
  if (!token) throw new Error('Set HERMITBOX_OPERATOR_TOKEN')
  let path: string
  let body: Record<string, unknown> | undefined
  switch (verb) {
    case 'shapes': {
      const provider = flag.value(rest, '--provider')
      if (!provider || !id) throw usage('shapes <region> --provider <name>')
      path = `/providers/${encodeURIComponent(provider)}/shapes?region=${encodeURIComponent(id)}`
      break
    }
    case 'acquire': {
      const provider = flag.value(rest, '--provider'),
        shape = flag.value(rest, '--shape')
      if (!provider || !shape || !id)
        throw usage(
          'acquire <region> --provider <name> --shape <name> [--idempotency-key <key>]',
        )
      path = '/nodes/acquire'
      body = { region: id, provider, shape }
      break
    }
    case 'acquisition':
      if (!id) throw usage('acquisition <acquisition-id>')
      path = `/acquisitions/${encodeURIComponent(id)}`
      break
    case 'cancel-acquisition':
      if (!id) throw usage('cancel-acquisition <acquisition-id>')
      path = `/acquisitions/${encodeURIComponent(id)}/cancel`
      body = {}
      break
    case 'release':
      if (!id) throw usage('release <node-id>')
      path = `/nodes/${encodeURIComponent(id)}/release`
      body = {}
      break
    case 'ls':
      path = '/nodes'
      break
    case 'get':
      if (!id) throw usage('get <node-id>')
      path = `/nodes/${encodeURIComponent(id)}`
      break
    case 'token':
      path = '/tokens'
      body = {
        region: id ?? 'default',
        ...(flag.value(rest, '--node')
          ? { node: flag.value(rest, '--node') }
          : {}),
      }
      break
    case 'drain':
    case 'undrain':
    case 'retire':
    case 'reinstate':
    case 'clear-quarantine':
      if (!id) throw usage(`${verb} <node-id>`)
      path = `/nodes/${encodeURIComponent(id)}/${verb}`
      body = {}
      break
    case 'lost': {
      const lost = usage(
        'lost <node-id> --fenced-by <proof> --reason <reason> [--force]',
      )
      if (!id) throw lost
      const option = (name: (typeof NODE_FLAGS)[number]) =>
        rest[rest.indexOf(name) + 1]
      if (!flag.has(rest, '--fenced-by') || !flag.has(rest, '--reason'))
        throw lost
      path = `/nodes/${encodeURIComponent(id)}/lost`
      body = {
        fencedBy: option('--fenced-by'),
        reason: option('--reason'),
        force: flag.has(rest, '--force'),
      }
      break
    }
    case 'events':
      path = '/events'
      break
    case 'summary':
      path = '/summary'
      break
    default:
      throw new Error(
        `Unknown node command: ${given}. Run 'hermitbox node --help' for the verbs.`,
      )
  }
  const response = await fetch(`${base}/fleet/v1${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(verb === 'acquire'
        ? {
            'Idempotency-Key':
              flag.value(rest, '--idempotency-key') ?? crypto.randomUUID(),
          }
        : {}),
      'x-operator': process.env.HERMITBOX_OPERATOR ?? 'cli',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const result = await response.json()
  if (!response.ok) throw new Error(`Operator API refused: ${response.status}`)
  return result
}
