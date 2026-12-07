// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The `hermitbox db` verbs with `--on cloudflare`, against the hermitbox-db Worker that
 * `db link cloudflare` put in the user's account (`db-cloud.ts`), and `db bridge`, which serves
 * one of its databases on 127.0.0.1 with the integration's bridge for as long as it runs. A
 * database's wire token is the bridge's alone: these verbs never print it. Not for local
 * databases (`db.ts`).
 */
import { listen } from '../../integrations/postgres/bridge.ts'
import { linked } from './db-cloud.ts'
import { DB_GUARANTEE } from './db-verbs.ts'

/** A database as the Worker shows it. */
export type CloudDatabase = {
  name: string
  created_at: number
  fork_of: string | null
  token?: string
  [stat: string]: unknown
}

const GUARANTEE = `${DB_GUARANTEE}, 128 MB, in your Cloudflare account`

/** Leaves the wire token out of what is printed. */
export function shown({ token: _token, ...database }: CloudDatabase) {
  return database
}

function need(name: string | undefined) {
  if (!name)
    throw new Error(
      'Name the database: hermitbox db <verb> <name> --on cloudflare',
    )
  return encodeURIComponent(name)
}

/** One linked database's bridge address and its own token, for a sandbox spec (`db-spec.ts`). */
export async function cloudDatabase(name: string) {
  const cloud = linked()
  const database = await cloud.ask<CloudDatabase>(
    'GET',
    `/databases/${encodeURIComponent(name)}`,
  )
  if (!database.token) throw new Error(`${name} gave no wire token`)
  return { wire: cloud.wire, token: database.token }
}

export async function cloudVerb(verb: string | undefined, rest: string[]) {
  const cloud = linked()
  const bridgeHint = (name: string) =>
    `Reach it with \`hermitbox db bridge ${name}\`, which prints its DATABASE_URL.`
  switch (verb) {
    case 'create': {
      const made = await cloud.ask<CloudDatabase>('POST', '/databases', {
        name: rest[0],
      })
      console.error(
        `Created ${made.name}: ${GUARANTEE}. ${bridgeHint(made.name)}`,
      )
      return shown(made)
    }
    case 'ls':
      return (await cloud.ask<CloudDatabase[]>('GET', '/databases')).map(shown)
    case 'url':
      return shown(
        await cloud.ask<CloudDatabase>('GET', `/databases/${need(rest[0])}`),
      )
    case 'fork': {
      const made = await cloud.ask<CloudDatabase>(
        'POST',
        `/databases/${need(rest[0])}/fork`,
        { to: rest[1] },
      )
      console.error(
        `Forked ${rest[0]} into ${made.name}: ${GUARANTEE}. ${bridgeHint(made.name)}`,
      )
      return shown(made)
    }
    case 'sleep':
      await cloud.ask('POST', `/databases/${need(rest[0])}/sleep`)
      console.error(`${rest[0]} is asleep; the next connection wakes it.`)
      return
    case 'rm':
      await cloud.ask('DELETE', `/databases/${need(rest[0])}`)
      console.error(
        `Deleted ${rest[0]} and its data from your Cloudflare account.`,
      )
      return
    case 'bridge':
      return bridge(cloud, rest)
  }
  throw new Error(
    'Usage: hermitbox db <create|ls|url|fork|sleep|rm> [name] --on cloudflare, or hermitbox db bridge <name> [port]',
  )
}

/** Serves one database on 127.0.0.1 until interrupted. */
async function bridge(cloud: ReturnType<typeof linked>, rest: string[]) {
  const name = need(rest[0])
  const port = rest[1] === undefined ? 0 : Number(rest[1])
  if (!Number.isInteger(port) || port < 0)
    throw new Error(`Not a port: ${rest[1]}`)
  const database = await cloud.ask<CloudDatabase>('GET', `/databases/${name}`)
  if (!database.token) throw new Error(`${rest[0]} gave no wire token`)
  const served = await listen(cloud.wire, database.token, port)
  console.log(
    `DATABASE_URL=postgres://postgres@127.0.0.1:${served.port}/postgres`,
  )
  console.error(
    `Bridging ${rest[0]} on 127.0.0.1:${served.port} to your Cloudflare account until you stop this (Ctrl-C): ${GUARANTEE}.`,
  )
  await new Promise(() => undefined)
}
