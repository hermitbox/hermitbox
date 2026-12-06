// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `postgres` in a sandbox spec (`--spec <file>`): the name of a `hermitbox db` database to put in
 * the sandbox. It is resolved here, on the client, and never sent to the API: the database lives
 * in this user's supervisor, which no node or control plane knows of. A local database is refused
 * by name, because a sandbox never reaches this host's services, whatever its network. Not for
 * running databases (`db-serve.ts`).
 */
import type { MakeRequest } from 'hermitbox'
import type { DatabaseView } from './db-serve.ts'
import { checkName } from './db-store.ts'

/** A spec as a file holds it: a make request, and perhaps the database to put in it. */
export type Spec = MakeRequest & { postgres?: unknown }

/** Why a local database can't be put in a sandbox, and what will turn it on. */
export function localRefusal(database: DatabaseView) {
  return [
    `postgres: ${database.name} is a database on this machine (${database.url}), and a sandbox never reaches this host's services, whatever its network: Hermitbox keeps sandboxes off the host.`,
    'Missing: a relay that carries its connections from this host into the sandbox. Until it exists, use the DATABASE_URL from this machine, not from a sandbox.',
  ].join(' ')
}

/** The make request a spec stands for: `postgres` resolved, or refused by name. */
export async function resolveSpec(
  spec: Spec,
  find: (name: string) => Promise<DatabaseView>,
): Promise<MakeRequest> {
  const { postgres, ...request } = spec
  if (postgres === undefined) return request
  if (typeof postgres !== 'string')
    throw new Error(
      'postgres is the name of a database: hermitbox db ls lists them',
    )
  const database = await find(checkName(postgres)).catch((error: unknown) => {
    throw new Error(
      `postgres: ${postgres}: ${error instanceof Error ? error.message : String(error)}; make it with hermitbox db create ${postgres}`,
    )
  })
  // Every database is local today. One on Cloudflare will be put in the sandbox here.
  throw new Error(localRefusal(database))
}
