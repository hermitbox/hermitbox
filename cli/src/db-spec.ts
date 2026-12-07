// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `postgres` in a sandbox spec (`--spec <file>`): a `hermitbox db` database to put in the sandbox,
 * resolved here, on the client, and never sent to the API as such.
 *
 * - `"postgres": "dev"` names a database on this machine. It is refused by name: a sandbox never
 *   reaches this host's services, whatever its network.
 * - `"postgres": { "name": "dev", "on": "cloudflare" }` names one in the linked Cloudflare account.
 *   The request gains, as sealed secrets, the database's own token (`HERMITBOX_PG_TOKEN`), a
 *   password of its own that the bridge asks every client for (`HERMITBOX_PG_PASSWORD`) and a
 *   `DATABASE_URL` on 127.0.0.1 holding it, and the Worker's host in an egress allowlist if the
 *   spec has one;
 *   and a `postgres-bridge` process, which the sandbox's agent keeps running on every boot. Once the
 *   sandbox is made, its image is checked for Bun or Node before anything is written; then the
 *   bridge (`integrations/postgres/bridge.bundle.txt`) goes into its storage, so a wake, restart,
 *   move or fork finds it. A spec with `network: none`, or an image with neither runtime, is
 *   refused by name, and the sandbox just made for it is deleted.
 *
 * Not for running databases (`db-serve.ts`) or managing Cloudflare ones (`db-cloud-verbs.ts`).
 */
import { createHmac } from 'node:crypto'
import type { MakeRequest, Sandbox } from 'hermitbox'
import { SECOND_MS } from '../../control/src/durations.ts'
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
/** The address a sandbox's clients use: the bridge, with the sandbox's own password. */
export const sandboxDatabaseUrl = (password: string) =>
  `postgres://postgres:${password}@127.0.0.1:${BRIDGE_PORT}/postgres`
/** The secrets a Cloudflare database fills, which a spec can't set itself. */
const FILLED = ['DATABASE_URL', 'HERMITBOX_PG_TOKEN', 'HERMITBOX_PG_PASSWORD']
/** A sandbox's bridge password: 32 bytes, URL-safe. With the create's idempotency key it is
 * derived from that key under the database's own token, so a retried create sends the very same
 * request and only a holder of the token can work it out; without one, it is random. */
export function bridgePassword(token: string, name: string, key?: string) {
  if (key === undefined)
    return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
      'base64url',
    )
  return createHmac('sha256', token)
    .update(`hermitbox db bridge password\0${name}\0${key}`)
    .digest('base64url')
}
/** The process that runs the bridge, as the sandbox's spec names it. */
export const BRIDGE_PROCESS = 'postgres-bridge'
/** Where the bridge lives, relative to the sandbox's storage: the files API writes there, and a
 * spec process starts there on every tier. */
export const BRIDGE_FILE = '.hermitbox/postgres-bridge.mjs'
/** Exits 0 where the runtime has the global WebSocket the bridge needs. */
const HAS_WEBSOCKET = "process.exit(typeof WebSocket === 'function' ? 0 : 1)"
/** Exits 0 when something already listens on the bridge's port. */
const LISTENING = `require('net').connect(${BRIDGE_PORT},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))`
/** A shell's exit status for a command it can't find (POSIX, Shell Command Language 2.8.2). */
const NO_COMMAND = 127
/** How long the bridge has to start listening: the process checks for its file each second. */
const BRIDGE_TRIES = 50
const BRIDGE_POLL_MS = 200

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
  /** The create's idempotency key, when the caller named one: retries resolve the same. */
  key?: string,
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
  const path = BRIDGE_FILE
  const image = request.image ?? 'the default image'
  return {
    request: cloudRequest(
      request,
      name,
      database,
      path,
      bridgePassword(database.token, name, key),
    ),
    after: (sandbox) => placeBridge(sandbox, name, image, path),
  }
}

/** The request with the database's token, its URL and its host added; nothing else widened. */
export function cloudRequest(
  request: MakeRequest,
  name: string,
  database: CloudDatabase,
  path: string,
  password: string,
): MakeRequest {
  const host = new URL(database.wire).host
  if (request.network === 'none')
    throw new Error(
      `postgres: ${name} is on Cloudflare at ${host}, and a sandbox with network: none reaches nothing. Give it network: internet; an egress allowlist may hold just ${host}.`,
    )
  for (const field of [request.env, request.secrets])
    if (field && FILLED.some((key) => key in field))
      throw new Error(
        `postgres: ${name} sets ${FILLED.join(', ')} itself; the spec sets one already.`,
      )
  // The bridge asks every client for the sandbox's password; its port still stays unexposed by the
  // spec, as one more door shut.
  if (request.ports?.some((port) => port.port === BRIDGE_PORT))
    throw new Error(
      `postgres: ${name}'s bridge serves the database on ${BRIDGE_PORT} inside the sandbox, so the spec can't expose port ${BRIDGE_PORT}. Serve the app on another port.`,
    )
  // The bridge goes in and is checked by running commands in the sandbox, which a stopped one has none of.
  if (request.start === false)
    throw new Error(
      `postgres: ${name} is put in the sandbox while it runs, to check its image and start its bridge, so the spec can't make it stopped (start: false). Make it running; stop it afterwards if you like.`,
    )
  // A deny rule wins over the allow the database needs, so the bridge would never reach it.
  const denied = request.egress?.deny?.find(
    (rule) =>
      rule === host || (rule.startsWith('*.') && host.endsWith(rule.slice(1))),
  )
  if (denied)
    throw new Error(
      `postgres: ${name} is on Cloudflare at ${host}, and the spec's egress denies ${denied}, which wins over the allow the database needs. Take ${denied} off the deny list.`,
    )
  // A sandbox made from a snapshot, or from a template's copy, keeps its source's processes only
  // when the request names none; the bridge would take their place, and the CLI can't read them.
  const source = request.snapshot ?? request.template
  if (source && request.processes === undefined)
    throw new Error(
      `postgres: ${name} adds its bridge to the spec's processes, which would replace those ${source} starts. List them in the spec's "processes" ([] if it has none), and the bridge is added to them.`,
    )
  const allow = request.egress?.allow
  return {
    ...request,
    // All three are secrets: sealed by control, never in the spec's env, a label or an argument.
    secrets: {
      ...request.secrets,
      HERMITBOX_PG_TOKEN: database.token,
      HERMITBOX_PG_PASSWORD: password,
      DATABASE_URL: sandboxDatabaseUrl(password),
    },
    // The spec's own processes start with the bridge, on every boot; each waits for it as the
    // entrypoint does.
    processes: [
      ...(request.processes ?? []).map((process) =>
        process.command.length
          ? { ...process, command: afterBridge(process.command) }
          : process,
      ),
      bridgeProcess(path, database.wire),
    ],
    ...(request.entrypoint?.length
      ? { entrypoint: afterBridge(request.entrypoint) }
      : {}),
    ...(request.egress && allow && !allow.includes(host)
      ? { egress: { ...request.egress, allow: [...allow, host] } }
      : {}),
  }
}

/** How long a spec's own entrypoint waits for the bridge before it starts anyway. */
export const BRIDGE_WAIT_MS = 30 * SECOND_MS

/** The spec's own entrypoint or process, started once the bridge listens: the agent starts the entrypoint
 * before its processes, and the bridge only once its file is written after the sandbox is made, so
 * an entrypoint that connects at startup (migrations, say) would find nothing there and could take
 * the sandbox down with it. It waits on the kernel's own table of listening sockets in the
 * sandbox's network, the one place every tier shows whatever its working directory. The wait is
 * bounded: a bridge that never listens (its runtime gone from the image, a crash at start) leaves a
 * line on stderr, in the sandbox's logs, and the command starts and meets the failure itself. */
export function afterBridge(
  entrypoint: readonly string[],
  port = BRIDGE_PORT,
  waitMs = BRIDGE_WAIT_MS,
) {
  const hex = port.toString(16).toUpperCase().padStart(4, '0')
  const listening = `0100007F:${hex} 00000000:0000 0A`
  const tries = Math.ceil(waitMs / BRIDGE_POLL_MS)
  const seconds = BRIDGE_POLL_MS / SECOND_MS
  const late =
    `hermitbox: the database bridge is not listening on 127.0.0.1:${port} ` +
    `after ${waitMs / SECOND_MS}s; starting anyway`
  return [
    'sh',
    '-c',
    `i=0; until grep -q '${listening}' /proc/net/tcp 2>/dev/null; do ` +
      `i=$((i+1)); if [ "$i" -ge ${tries} ]; then echo '${late}' >&2; break; fi; ` +
      `sleep ${seconds}; done; exec "$@"`,
    'entrypoint',
    ...entrypoint,
  ]
}

/** The bridge's process: it waits for its file in the sandbox's storage, then runs it with
 * the image's Bun or Node. The sandbox's agent starts it on every boot and again if it ends, so
 * it outlives a wake, a restart, a move or a fork; the file lives where the data does. */
export function bridgeProcess(path: string, wire: string) {
  const script = [
    `while [ ! -f "$1" ]; do sleep 1; done`,
    'runtime=$(command -v bun || command -v node) || exit 1',
    'exec "$runtime" "$1" "$2" "$3"',
  ].join('; ')
  return {
    name: BRIDGE_PROCESS,
    command: [
      'sh',
      '-c',
      script,
      BRIDGE_PROCESS,
      path,
      wire,
      String(BRIDGE_PORT),
    ],
  }
}

/** Checks the image runs the bridge and its port is free, before anything is written into the
 * sandbox, then puts the bridge in its storage and waits until the bridge itself holds the port:
 * its ready marker, written only once it listens, not just any listener on 5432. */
export async function placeBridge(
  sandbox: Sandbox,
  name: string,
  image: string,
  path: string,
) {
  // The bridge's process starts under sh, which picks Bun or Node at each boot: the spec names it
  // before there is a sandbox to look in. A distroless image has no sh at all.
  // Only the shell's own "not found" is a missing sh; any other failure is said as it is.
  const found = await sandbox
    .run(['sh', '-c', 'command -v bun || command -v node'])
    .catch((error: unknown) => {
      throw new Error(
        `postgres: ${name}'s bridge couldn't be checked in the sandbox: ${error instanceof Error ? error.message : String(error)}`,
      )
    })
  if (found.code === NO_COMMAND)
    throw new Error(
      `postgres: ${name}'s bridge starts under sh with Bun or Node 22, and ${image} has no sh (a distroless image has none). Add a shell to the image, or use one that has it (oven/bun, node:22).`,
    )
  const runtime = found.stdout.trim().split('\n')[0]
  // A create retried with its idempotency key answers with the sandbox made the first time: its
  // bridge is already in place and running, which is done, not a port taken by something else.
  const ready = `${path}.ready`
  if (runtime && (await placed(sandbox, path, ready, runtime))) return
  if (found.code !== 0 || !runtime)
    throw new Error(
      `postgres: ${name} needs Bun or Node 22 in the sandbox's image to run its bridge, and ${image} has neither. Add one to the image, or use one that has it (oven/bun, node:22).`,
    )
  // The bridge speaks to the database over the runtime's own WebSocket, which Node has only from 22.
  if ((await sandbox.run([runtime, '-e', HAS_WEBSOCKET])).code !== 0)
    throw new Error(
      `postgres: ${name}'s bridge needs a global WebSocket, and ${image}'s ${runtime} has none. Use Bun or Node 22 or later (oven/bun, node:22).`,
    )
  // Nothing runs the bridge yet, so anything on its port is another program's, which DATABASE_URL
  // would reach instead of the database.
  if ((await sandbox.run([runtime, '-e', LISTENING])).code === 0)
    throw new Error(
      `postgres: ${name}'s bridge listens on 127.0.0.1:${BRIDGE_PORT}, and something in ${image} already does. Stop it, or leave DATABASE_URL to the bridge.`,
    )
  await sandbox.files.delete(ready).catch(() => undefined)
  await sandbox.write(path, bridgeSource)
  for (let tries = 0; tries < BRIDGE_TRIES; tries++) {
    // The files API resolves the path in the storage, as the process does.
    if (
      await sandbox.files.stat(ready).then(
        () => true,
        () => false,
      )
    )
      return
    await Bun.sleep(BRIDGE_POLL_MS)
  }
  throw new Error(
    `postgres: ${name}'s bridge did not take 127.0.0.1:${BRIDGE_PORT} in the sandbox; its log is in the sandbox's logs under process:${BRIDGE_PROCESS}.`,
  )
}

/** Whether this sandbox already has this bridge, running: its file as this CLI ships it, a ready
 * marker (written by the bridge only once it holds its port, and removed as it starts), and the
 * process the marker names still alive and still the bridge. What it can't confirm is no. */
async function placed(
  sandbox: Sandbox,
  path: string,
  ready: string,
  runtime: string,
) {
  const marker = await sandbox.read(ready).catch(() => undefined)
  const pid = Number(marker?.trim())
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if ((await sandbox.read(path).catch(() => undefined)) !== bridgeSource)
    return false
  const alive = `try{process.kill(${pid},0);process.exit(require('fs').readFileSync('/proc/${pid}/cmdline','utf8').includes(${JSON.stringify(path.split('/').pop())})?0:1)}catch{process.exit(1)}`
  return (await sandbox.run([runtime, '-e', alive])).code === 0
}
