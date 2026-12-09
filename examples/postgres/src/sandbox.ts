// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A database's sandbox: one Hermitbox sandbox on the demo's host, made from
 * the `postgres-18` template (template.ts), forked from a snapshot, found,
 * woken, asked a query and deleted through the SDK. It has no internet, one
 * unit of the host, an idle timer, and one public TCP port: the host's edge
 * gives Postgres's port 5432 a port of its own, so `psql` reaches it from
 * anywhere, and a connection to that port wakes the sandbox when it sleeps.
 *
 * Inside, `start.sh` (in `sandbox/`) runs Postgres on 127.0.0.1:5433 and a
 * relay on 5432 that holds each connection until Postgres answers, so the
 * connection that wakes the sandbox is the one that gets in.
 *
 * Not for the database's record or its deadlines (database.ts).
 */
import {
  Hermitbox,
  HermitboxError,
  type Sandbox,
  type SandboxOptions,
} from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { limits } from './limits.ts'

/** The template every database is made from, by name on the host. */
export const TEMPLATE = 'postgres-18'

/** Where the template keeps Postgres, its data and its scripts. */
const PG = '/data/postgres'
const SOCKET = '/data/socket'
/** The port Postgres itself listens on, inside the sandbox, and the one
 * the relay holds open for the edge. */
const INNER_PORT = 5433
export const PORT = 5432
/** Bytes in the kibibyte `du -k` counts in. */
const KIB = 1024
/** What `start.sh` leaves when the data passed its limit, and the
 * certificate its first start makes. */
const FULL = '/data/.hermitbox-postgres/full'
const CERTIFICATE = '/data/pgdata/server.crt'

/** The label every database's sandbox carries, so the demo's awake ones can
 * be counted, and the one naming its database. */
export const LABEL = { 'postgres.demo': 'database' }
const ID_LABEL = 'postgres.id'

export type HermitboxEnv = {
  HERMITBOX_API_URL: string
  HERMITBOX_API_KEY: string
}

export function client(env: HermitboxEnv) {
  return new Hermitbox({
    url: env.HERMITBOX_API_URL,
    key: env.HERMITBOX_API_KEY,
    // The global fetch, called as a plain function (the SDK's own default
    // would call it bound to the client).
    fetch: ((input, init) => fetch(input, init)) as typeof fetch,
  })
}

/** What every database's sandbox is given, made or forked. */
function settings(id: string, ttlS: number) {
  return {
    network: 'none',
    ports: [
      { name: 'postgres', port: PORT, audience: 'public', front: 'port' },
    ],
    resources: { memoryMb: limits.memoryMb, pidsLimit: limits.pids },
    require: ['memory-limit', 'cpu-limit', 'private-pids'],
    idle: limits.idleS,
    ttl: ttlS,
    labels: { ...LABEL, [ID_LABEL]: id },
    idempotencyKey: id,
    // start.sh stops Postgres past this much data: the host bounds no disk.
    env: { POSTGRES_DATA_KB: String(Math.floor(limits.dataBytes / KIB)) },
  } satisfies SandboxOptions
}

/** Makes database `id`'s sandbox from the template, ending at `ttlS` from now
 * at the latest. Its first start sets `password` and makes its own TLS key;
 * the password goes as a sealed secret, never in the sandbox's record. The id
 * is the request's idempotency key, so a retried make returns the same
 * sandbox. */
export function make(
  hb: Hermitbox,
  id: string,
  password: string,
  ttlS: number,
) {
  return hb.sandbox({
    template: TEMPLATE,
    secrets: { POSTGRES_PASSWORD: password },
    ...settings(id, ttlS),
  })
}

/** Copies `parent` as it is now into a new sandbox for database `id`: a
 * snapshot of its data, a fork of that, and the snapshot deleted once the
 * fork has its own copy. The fork keeps the template's start command and
 * starts awake with the parent's tables and its password, which
 * `setPassword` then changes; its port and timers are given again, as a
 * snapshot doesn't carry them. */
export async function fork(
  parent: Sandbox,
  id: string,
  ttlS: number,
): Promise<Sandbox> {
  const snapshot = await parent.snapshot()
  try {
    return await snapshot.fork(settings(id, ttlS))
  } finally {
    await snapshot.delete().catch(() => undefined)
  }
}

/** How many of the demo's sandboxes are awake now, by Hermitbox's own list. */
export async function awake(hb: Hermitbox) {
  return (await hb.sandboxes({ labels: LABEL, state: 'running' })).length
}

/** Deletes whatever sandbox was made for database `id`: a make that failed
 * after Hermitbox took it leaves one the database never recorded. */
export async function discard(hb: Hermitbox, id: string) {
  for (const box of await hb.sandboxes({ labels: { [ID_LABEL]: id } }))
    await box.delete()
}

/** States a sandbox is in while it can't be woken: it is gone or broken. */
const ENDED = new Set(['failed', 'deleted', 'deleting'])

/** What looking a sandbox up found: awake, or asleep (or stopped) and able
 * to wake, or gone. */
export type Found =
  | { state: 'awake'; box: Sandbox }
  | { state: 'asleep'; box: Sandbox }
  | { state: 'gone' }

/** Finds sandbox `id` without waking it. */
export async function find(hb: Hermitbox, id: string): Promise<Found> {
  try {
    const box = await hb.sandbox(id, { wake: false })
    if (ENDED.has(box.state)) return { state: 'gone' }
    return box.state === 'running'
      ? { state: 'awake', box }
      : { state: 'asleep', box }
  } catch (error) {
    if (
      error instanceof HermitboxError &&
      [StatusCodes.NOT_FOUND, StatusCodes.GONE].includes(error.status)
    )
      return { state: 'gone' }
    throw error
  }
}

/** The public port the host's edge gave Postgres. */
export function publicPort(box: Sandbox): number | undefined {
  return box.toJSON().endpoints.find((e) => e.name === 'postgres')?.publicPort
}

/** Waits for `start.sh`'s mark that Postgres answers (at most 15 s), then
 * runs `psql` over its Unix socket with the SQL on its input. */
const PSQL = [
  `if [ -e ${FULL} ]; then cat >/dev/null; echo 'This database passed its ${limits.dataBytes / KIB / KIB} MB of data, so Postgres was stopped; the demo deletes it.'; exit 1; fi`,
  'i=0',
  'until [ -e /tmp/ready ] || [ $i -ge 300 ]; do sleep 0.05; i=$((i+1)); done',
  `exec ${PG}/bin/psql -X -v ON_ERROR_STOP=1 -P pager=off -h ${SOCKET} -p ${INNER_PORT} -U postgres -d postgres -f - 2>&1`,
].join('; ')

export type Answer = { ok: boolean; output: string; ms: number }

/** Runs `sql` in the database as `postgres`, each statement bounded by
 * `limits.statementMs`, and gives back what `psql` printed. */
export async function query(box: Sandbox, sql: string): Promise<Answer> {
  const result = await box.run(['sh', '-c', PSQL], {
    stdin: sql,
    env: {
      LD_LIBRARY_PATH: `${PG}/lib`,
      PGOPTIONS: `-c statement_timeout=${limits.statementMs}`,
    },
    timeout: limits.commandS,
  })
  const output = result.timedOut
    ? `${result.stdout}\nStopped after ${limits.commandS} s.`
    : result.stdout
  return {
    ok: result.code === 0 && !result.timedOut,
    output: clip(output),
    ms: result.durationMs,
  }
}

/** The database's own self-signed TLS certificate, which `psql` pins: read
 * once Postgres answers, so its first start has made it. */
export async function certificate(box: Sandbox): Promise<string> {
  const result = await box.run(
    [
      'sh',
      '-c',
      `i=0; until [ -e /tmp/ready ] || [ $i -ge 300 ]; do sleep 0.05; i=$((i+1)); done; cat ${CERTIFICATE}`,
    ],
    { timeout: limits.commandS },
  )
  if (result.code !== 0 || !result.stdout.includes('BEGIN CERTIFICATE'))
    throw new Error("the database's certificate couldn't be read")
  return result.stdout
}

/** Gives the database a password of its own: a fork starts with its
 * parent's. Sent on psql's input, so it shows in no command line. */
export async function setPassword(box: Sandbox, password: string) {
  const answer = await query(box, `ALTER ROLE postgres PASSWORD '${password}';`)
  if (!answer.ok) throw new Error('the copy kept its parent password')
}

export function clip(text: string, max: number = limits.outputChars) {
  return text.length > max ? `${text.slice(0, max)}\n…` : text
}

/** A wake Hermitbox recorded: when, what woke it (a connection through the
 * edge, or a request such as the page's), how, and how long it took. */
export type Wake = {
  at: string
  by: 'connection' | 'page'
  tier: string
  ms: number
}

/** Where reading a sandbox's events left off: the newest event's time and
 * id. Times are kept to the millisecond here and to the microsecond by
 * Hermitbox, so the id tells an event already read from a new one. */
export type Cursor = { at: string; id: number }

/** The wakes recorded after `cursor`, oldest first, and the cursor past the
 * newest event read. */
export async function wakes(
  box: Sandbox,
  cursor?: Cursor,
): Promise<{ wakes: Wake[]; cursor?: Cursor }> {
  const found: Wake[] = []
  let last = cursor
  for await (const event of box.events(cursor ? { since: cursor.at } : {})) {
    const id = Number(event.id)
    if (cursor && id <= cursor.id) continue
    last = { at: event.at, id }
    if (event.kind !== 'sandbox.woken') continue
    const data = event.data as {
      source: string
      tier: string
      durationMs: number
    }
    found.push({
      at: event.at,
      by: data.source === 'edge' ? 'connection' : 'page',
      tier: data.tier,
      ms: data.durationMs,
    })
  }
  return { wakes: found, cursor: last }
}

/** The bytes in the database's data directory, as Hermitbox last measured
 * them, without waking it. */
export async function dataBytes(box: Sandbox): Promise<number | undefined> {
  const sample = (await box.metrics()) as {
    metrics?: { dataUsedBytes?: number | null }
  }
  return sample.metrics?.dataUsedBytes ?? undefined
}
