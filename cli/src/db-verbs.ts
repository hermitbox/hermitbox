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
] as const
/** What the supervisor runs, which no person types. */
export const DB_INTERNAL_VERBS = ['instance'] as const

/** What a person is told a database is, wherever one is made. */
export const DB_GUARANTEE =
  'a development database: one backend, shared by every connection'

/** How long a database waits without a connection before it sleeps, unless the environment says. */
export const IDLE_MS = 5 * MINUTE_MS
