// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The `hermitbox db` verbs with `--on cloudflare`, against the hermitbox-db Worker that
 * `db link cloudflare` put in the user's account (`db-cloud.ts`), and `db bridge`, which serves
 * one of its databases on 127.0.0.1 with the integration's bridge for as long as it runs. A
 * database's wire token is the bridge's alone: these verbs never print it. `db bridge --wire`
 * serves any database that speaks the integration's wire (the Postgres demo's, say) with the token
 * from HERMITBOX_PG_TOKEN, and needs no link. Not for local databases (`db.ts`).
 */
import { createHmac } from 'node:crypto'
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
  if (verb === 'bridge' && rest.includes('--wire')) {
    const target = wireTarget(rest)
    return serveBridge(
      target.url,
      target.token,
      target.port,
      (bound) =>
        `Bridging ${target.url} on 127.0.0.1:${bound} until you stop this (Ctrl-C).`,
    )
  }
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
    'Usage: hermitbox db <create|ls|url|fork|sleep|rm> [name] --on cloudflare, hermitbox db bridge <name> [port], or hermitbox db bridge --wire <wss://…> [port] with its token in the environment',
  )
}

/** A port argument: 0, or none, for any free one. */
function portOf(value: string | undefined) {
  const port = value === undefined ? 0 : Number(value)
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error(`Not a port: ${value}`)
  return port
}

/** `db bridge --wire <url> [port]`: the database's wire address, its token from the
 * environment (an argument would sit in the shell's history and the process list), and the
 * port. Only `wss://`, or `ws://` to this machine, so the token never crosses a network in the
 * clear. */
export function wireTarget(rest: string[], env = process.env) {
  const at = rest.indexOf('--wire')
  const url = rest[at + 1]
  const others = rest.filter((_, index) => index !== at && index !== at + 1)
  let parsed: URL | undefined
  try {
    parsed = url ? new URL(url) : undefined
  } catch {
    parsed = undefined
  }
  const local =
    parsed?.protocol === 'ws:' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  if (!parsed || !(parsed.protocol === 'wss:' || local))
    throw new Error(
      'Usage: hermitbox db bridge --wire wss://…/wire [port]: a wss:// address, or ws:// on this machine',
    )
  const token = env.HERMITBOX_PG_TOKEN
  if (!token)
    throw new Error(
      "Set HERMITBOX_PG_TOKEN to the database's wire token: hermitbox db bridge --wire takes it from there, never from an argument.",
    )
  return { url: parsed.toString(), token, port: portOf(others[0]) }
}

/** The password a bridge on this machine asks every client for: derived from the database's
 * token, so it is the same each time the bridge starts and only a holder of the token can work
 * it out. Another account on this machine reaches 127.0.0.1 as well. */
export function hostBridgePassword(token: string) {
  return createHmac('sha256', token)
    .update('hermitbox db bridge host password')
    .digest('base64url')
}

/** Serves one database on 127.0.0.1 until interrupted; `told` says what it is bridging. */
async function serveBridge(
  url: string,
  token: string,
  port: number,
  told: (port: number) => string,
) {
  const password = hostBridgePassword(token)
  const served = await listen(url, token, port, password)
  console.log(
    `DATABASE_URL=postgres://postgres:${password}@127.0.0.1:${served.port}/postgres`,
  )
  console.error(told(served.port))
  await new Promise(() => undefined)
}

/** Serves one database on 127.0.0.1 until interrupted. */
async function bridge(cloud: ReturnType<typeof linked>, rest: string[]) {
  const name = need(rest[0])
  const port = portOf(rest[1])
  const database = await cloud.ask<CloudDatabase>('GET', `/databases/${name}`)
  if (!database.token) throw new Error(`${rest[0]} gave no wire token`)
  await serveBridge(
    cloud.wire,
    database.token,
    port,
    (bound) =>
      `Bridging ${rest[0]} on 127.0.0.1:${bound} to your Cloudflare account until you stop this (Ctrl-C): ${GUARANTEE}.`,
  )
}
