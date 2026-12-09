// SPDX-License-Identifier: AGPL-3.0-only
/**
 * An agent's computer: one Hermitbox sandbox on the demo's host, made, found,
 * woken and deleted through the SDK. It has no internet, one unit of the host,
 * a few ports it can give URLs, and an idle timer: Hermitbox sleeps it after
 * `limits.idleS` with no command and no request to its URLs, and the next of
 * either wakes it with its files.
 *
 * A sleep on a server host stops the sandbox's processes, so its entrypoint
 * starts again every server the agent started (`SERVICES`) before it waits,
 * and a URL keeps answering after a wake.
 *
 * Not for the agent's tools (tools.ts) or its conversation (session.ts).
 */
import { Hermitbox, HermitboxError, type Sandbox } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { HERMITBOX_VERSION } from '../../../control/src/generated/release.ts'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'
import { limits } from './limits.ts'

/** Python 3.12 with NumPy, pandas and Matplotlib on Debian, Hermitbox's own
 * interpreter image of this release; the server preset's image policy admits
 * Hermitbox's images. */
export const IMAGE = `ghcr.io/hermitbox/hermitbox-python-interpreter:${HERMITBOX_VERSION}`

/** The sandbox's working directory, its data directory: what a sleep keeps. */
export const DATA = '/data'
/** Where the agent's servers are written down, one shell script per port,
 * and where each writes its process id and its output. */
export const SERVICES = `${DATA}/.agent/services`
export const RUN = `${DATA}/.agent/run`
export const LOGS = `${DATA}/.agent/logs`

/** The folders an agent can fill, as the ordinary user the sandbox runs as:
 * its data and the temporary ones. The host enforces no disk quota on a
 * sandbox, so the demo counts these itself. */
export const WRITABLE = [DATA, '/tmp', '/var/tmp']

/** A shell function, `counted`, that prints the KiB in the `WRITABLE`
 * folders that exist, and fails when `du` can't count all of them (an
 * unreadable folder, say): a count that failed is never taken as small. */
export const COUNTED = [
  'counted() {',
  `  set --; for d in ${WRITABLE.join(' ')}; do [ -d "$d" ] && set -- "$@" "$d"; done`,
  '  out=$(du -skx "$@" 2>/dev/null) || return 1',
  `  printf '%s\\n' "$out" | awk '{ s += $1 } END { print s + 0 }'`,
  '}',
].join('\n')

/** The label every agent's sandbox carries, so the demo's awake ones can be
 * counted, and the one naming its agent. */
export const LABEL = { 'agent.demo': 'agent' }
const AGENT_LABEL = 'agent.id'

/** The entrypoint: start every server the agent wrote down, then the SDK's
 * keep-alive (`"$@"`). Runs on every start, the first and each wake. */
const BOOT = [
  `mkdir -p ${SERVICES} ${RUN} ${LOGS}`,
  // Process ids noted before a sleep name nothing after it.
  `rm -f ${RUN}/*.pid`,
  `for f in ${SERVICES}/*.sh; do [ -f "$f" ] && (cd ${DATA} && sh "$f" &); done`,
  'exec "$@"',
].join('; ')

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

/** Makes agent `agent`'s sandbox, ending at `ttlS` from now at the latest.
 * The agent's id is the request's idempotency key, so a retried make returns
 * the same sandbox. */
export function make(hb: Hermitbox, agent: string, ttlS: number) {
  return hb.sandbox({
    image: IMAGE,
    entrypoint: ['sh', '-c', BOOT, 'boot', ...SDK_DEFAULTS.entrypoint],
    env: { HOME: DATA, MPLCONFIGDIR: `${DATA}/.agent/matplotlib` },
    network: 'none',
    resources: { memoryMb: limits.memoryMb, pidsLimit: limits.pids },
    require: ['memory-limit', 'cpu-limit', 'private-pids'],
    sparePorts: limits.ports,
    idle: limits.idleS,
    ttl: ttlS,
    labels: { ...LABEL, [AGENT_LABEL]: agent },
    idempotencyKey: agent,
  })
}

/** How many of the demo's sandboxes are awake now, by Hermitbox's own list. */
export async function awake(hb: Hermitbox) {
  return (await hb.sandboxes({ labels: LABEL, state: 'running' })).length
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

/** Hermitbox's code for a request no node has room for now. Control writes it
 * (`refusalMessage` in control/src/public-api.ts) and exports no constant. */
const NO_ROOM = 'no_room'

/** Whether `error` is the host saying it has no room for another computer. */
export function full(error: unknown) {
  return error instanceof HermitboxError && error.code === NO_ROOM
}

/** Wakes `box` and says how long Hermitbox took, in milliseconds. */
export async function wake(box: Sandbox) {
  const started = Date.now()
  await box.wake()
  return Date.now() - started
}

/** The bytes in the folders the agent can fill (`WRITABLE`), or `Infinity`
 * when they can't all be counted, so a failed count ends the agent rather
 * than letting its files grow unseen. */
export async function dataBytes(box: Sandbox) {
  try {
    const result = await box.run(['sh', '-c', `${COUNTED}\ncounted`], {
      timeout: limits.commandS,
    })
    const kib = Number.parseInt(result.stdout, 10)
    if (result.code !== 0 || result.timedOut || !Number.isFinite(kib))
      return Number.POSITIVE_INFINITY
    return kib * 1024
  } catch {
    return Number.POSITIVE_INFINITY
  }
}
