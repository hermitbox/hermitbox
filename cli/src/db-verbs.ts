// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** What `hermitbox db` takes and promises, apart from the code that runs it, so help can name
 * them without loading PGlite. */
import { MINUTE_MS } from '../../control/src/durations.ts'

export const DB_VERBS = [
  'create',
  'ls',
  'url',
  'fork',
  'sleep',
  'rm',
  'serve',
  'link',
  'unlink',
  'bridge',
] as const
/** The flags the verbs take: where a database is, what linking Cloudflare needs, and the wire
 * address `bridge` can take instead of a linked database. */
export const DB_FLAGS = [
  '--on',
  '--account',
  '--delete-worker',
  '--wire',
] as const
/** What the supervisor runs, which no person types. */
export const DB_INTERNAL_VERBS = ['instance'] as const

/** What a person is told a database is, wherever one is made. */
export const DB_GUARANTEE =
  'a development database: one backend, shared by every connection'

/** How long a database waits without a connection before it sleeps, unless the environment says. */
export const IDLE_MS = 5 * MINUTE_MS

/** The Worker's name in the user's account: always hermitbox-db, so it is plain whose it is. */
export const WORKER_NAME = 'hermitbox-db'
/**
 * The one permission `db link cloudflare` needs of its token: a token with only this, on only the
 * account it links, uploads the Worker and its Durable Objects, sets its key and turns on its
 * workers.dev address.
 */
export const PERMISSION = 'Account › Workers Scripts › Edit'
