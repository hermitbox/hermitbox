// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `postgres` in a sandbox spec (`--spec <file>`): a `hermitbox db` database to put in the sandbox,
 * resolved here, on the client, and never sent to the API as such.
 *
 * - `"postgres": "dev"` names a database on this machine. It is refused by name: a sandbox never
 *   reaches this host's services, whatever its network.
 * - `"postgres": { "name": "dev", "on": "cloudflare" }` names one in the linked Cloudflare account.
 *   The request gains the database's own token as a sealed secret (`HERMITBOX_PG_TOKEN`), a
 *   `DATABASE_URL` on 127.0.0.1, and the Worker's host in an egress allowlist if the spec has one;
 *   after the sandbox is made, the bridge (`integrations/postgres/bridge.bundle.txt`) is written
 *   into it and started with its Bun or Node. A spec with `network: none`, or an image with neither
 *   runtime, is refused by name.
 *
 * Not for running databases (`db-serve.ts`) or managing Cloudflare ones (`db-cloud-verbs.ts`).
 */
import type { MakeRequest, Sandbox } from 'hermitbox'
import bridgeSource from '../../integrations/postgres/bridge.bundle.txt' with {
  type: 'text',
}
import type { DatabaseView } from './db-serve.ts'
import { checkName } from './db-store.ts'

/** A spec as a file holds it: a make request, and perhaps the database to put in it. */
export type Spec = MakeRequest & { postgres?: unknown }

/** What a Cloudflare database gives a sandbox: its bridge's address and its own token. */
export type CloudDatabase = { wire: string; token: string }

/** The request to send, and what to do in the sandbox once it is made. */
export type Resolved = {
  request: MakeRequest
  after?: (sandbox: Sandbox) => Promise<void>
}

/** Where the bridge listens in the sandbox, as every Postgres client expects. */
export const BRIDGE_PORT = 5432
export const SANDBOX_DATABASE_URL = `postgres://postgres@127.0.0.1:${BRIDGE_PORT}/postgres`
const BRIDGE_PATH = '/tmp/hermitbox-pg-bridge.mjs'
/** How long the bridge has to start listening. */
const BRIDGE_TRIES = 50
const BRIDGE_POLL_MS = 100

/** Why a local database can't be put in a sandbox, and what will turn it on. */
export function localRefusal(database: DatabaseView) {
  return [
    `postgres: ${database.name} is a database on this machine (${database.url}), and a sandbox never reaches this host's services, whatever its network: Hermitbox keeps sandboxes off the host.`,
    'Missing: a relay that carries its connections from this host into the sandbox. Until it exists, use the DATABASE_URL from this machine, or put the database on Cloudflare: "postgres": { "name": "…", "on": "cloudflare" }.',
  ].join(' ')
}

/** The make request a spec stands for: `postgres` resolved, or refused by name. */
export async function resolveSpec(
  spec: Spec,
  find: (name: string) => Promise<DatabaseView>,
  findCloud?: (name: string) => Promise<CloudDatabase>,
): Promise<Resolved> {
  const { postgres, ...request } = spec
  if (postgres === undefined) return { request }
  if (typeof postgres === 'string') {
    const database = await find(checkName(postgres)).catch((error: unknown) => {
      throw new Error(
        `postgres: ${postgres}: ${error instanceof Error ? error.message : String(error)}; make it with hermitbox db create ${postgres}`,
      )
    })
    throw new Error(localRefusal(database))
  }
  const { name, on } = (postgres ?? {}) as { name?: unknown; on?: unknown }
  if (typeof name !== 'string' || on !== 'cloudflare' || !findCloud)
    throw new Error(
      'postgres is the name of a database on this machine, or { "name": "…", "on": "cloudflare" }: hermitbox db ls lists them',
    )
  const database = await findCloud(checkName(name)).catch((error: unknown) => {
    throw new Error(
      `postgres: ${name} on Cloudflare: ${error instanceof Error ? error.message : String(error)}; make it with hermitbox db create ${name} --on cloudflare`,
    )
  })
  return {
    request: cloudRequest(request, name, database),
    after: (sandbox) => startBridge(sandbox, name, database),
  }
}

/** The request with the database's token, its URL and its host added; nothing else widened. */
export function cloudRequest(
  request: MakeRequest,
  name: string,
  database: CloudDatabase,
): MakeRequest {
  const host = new URL(database.wire).host
  if (request.network === 'none')
    throw new Error(
      `postgres: ${name} is on Cloudflare at ${host}, and a sandbox with network: none reaches nothing. Give it network: internet; an egress allowlist may hold just ${host}.`,
    )
  for (const field of [request.env, request.secrets])
    if (field && ('DATABASE_URL' in field || 'HERMITBOX_PG_TOKEN' in field))
      throw new Error(
        `postgres: ${name} sets DATABASE_URL and HERMITBOX_PG_TOKEN itself; the spec sets one already.`,
      )
  const allow = request.egress?.allow
  return {
    ...request,
    env: { ...request.env, DATABASE_URL: SANDBOX_DATABASE_URL },
    secrets: { ...request.secrets, HERMITBOX_PG_TOKEN: database.token },
    ...(request.egress && allow && !allow.includes(host)
      ? { egress: { ...request.egress, allow: [...allow, host] } }
      : {}),
  }
}

/** Writes the bridge into the sandbox and starts it with the image's Bun or Node. */
export async function startBridge(
  sandbox: Sandbox,
  name: string,
  database: CloudDatabase,
) {
  const found = await sandbox.run([
    'sh',
    '-c',
    'command -v bun || command -v node',
  ])
  const runtime = found.stdout.trim().split('\n')[0]
  if (found.code !== 0 || !runtime)
    throw new Error(
      `postgres: ${name} needs Bun or Node 22 in the sandbox's image to run its bridge, and this image has neither. Use an image with one (oven/bun, node:22).`,
    )
  await sandbox.write(BRIDGE_PATH, bridgeSource)
  await sandbox.spawn([
    runtime,
    BRIDGE_PATH,
    database.wire,
    String(BRIDGE_PORT),
  ])
  const probe = `require('net').connect(${BRIDGE_PORT},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))`
  for (let tries = 0; tries < BRIDGE_TRIES; tries++) {
    if ((await sandbox.run([runtime, '-e', probe])).code === 0) return
    await Bun.sleep(BRIDGE_POLL_MS)
  }
  throw new Error(
    `postgres: ${name}'s bridge did not start listening on 127.0.0.1:${BRIDGE_PORT} in the sandbox.`,
  )
}
