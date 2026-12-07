// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Where `hermitbox db` keeps its databases on this machine, and the record of them: each one's
 * name, port and data directory, and what it was forked from. Only the supervisor
 * (`db-serve.ts`) writes the record; the verbs (`db.ts`) ask it. Not for running a database.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { userPaths } from './up-paths.ts'

/** The first port a database is given; each new one takes the next free port after it. */
export const FIRST_PORT = 54320
/** A database's name: what `DATABASE_URL`'s owner types, so short and plain. */
const NAME = /^[a-z][a-z0-9-]{0,62}$/

export type Database = {
  name: string
  port: number
  createdAt: string
  /** The database this one was copied from, if it is a fork. */
  forkOf: string | null
}

export type DbPaths = {
  /** Every database's data directory is below this one. */
  root: string
  /** The record of databases. */
  record: string
  /** The supervisor's control socket. */
  socket: string
  /** Held by the one running supervisor for its whole life. */
  lock: string
  /** The supervisor's output, for when it will not start. */
  log: string
}

export function dbPaths(env = process.env): DbPaths {
  const paths = userPaths(env)
  const root = join(paths.data, 'db')
  return {
    root,
    record: join(root, 'databases.json'),
    socket: join(paths.runtime, 'db.sock'),
    lock: join(paths.runtime, 'db.lock'),
    log: join(paths.state, 'db.log'),
  }
}

/** Refuses a name that is not a database name, saying what one is. */
export function checkName(name: string | undefined): string {
  if (!name || !NAME.test(name))
    throw new Error(
      `A database name is a lowercase letter, then up to 62 lowercase letters, digits or dashes; got ${JSON.stringify(name ?? '')}`,
    )
  return name
}

export function dataDir(paths: DbPaths, name: string) {
  return join(paths.root, 'data', name)
}

/** The URL a client connects with. Trust on loopback: only this machine reaches the port. */
export function urlFor(database: Pick<Database, 'port'>) {
  return `postgres://postgres@127.0.0.1:${database.port}/postgres`
}

export function readRecord(paths: DbPaths): Database[] {
  if (!existsSync(paths.record)) return []
  return JSON.parse(readFileSync(paths.record, 'utf8')) as Database[]
}

/** Writes the record whole, through a rename, so a crash leaves the old one or the new one. */
export function writeRecord(paths: DbPaths, databases: Database[]) {
  mkdirSync(paths.root, { recursive: true, mode: 0o700 })
  const next = `${paths.record}.next`
  writeFileSync(next, `${JSON.stringify(databases, null, 2)}\n`, {
    mode: 0o600,
  })
  renameSync(next, paths.record)
}

/** The lowest port from `FIRST_PORT` that no database holds and `free` says nothing else does. */
export async function nextPort(
  databases: Database[],
  free: (port: number) => Promise<boolean>,
) {
  const held = new Set(databases.map((database) => database.port))
  for (let port = FIRST_PORT; port < FIRST_PORT + 1000; port++)
    if (!held.has(port) && (await free(port))) return port
  throw new Error(`No free port from ${FIRST_PORT} to ${FIRST_PORT + 999}`)
}
