// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The demo's limits, in one place: what one agent's sandbox may use, how long
 * an agent lives, and how much the whole demo does at once, in an hour and in
 * a day. The counts a deploy may change come from the Worker's variables
 * (`VARS`), with small defaults without them.
 *
 * Not for enforcing them: the gate (gate.ts), the session (session.ts) and
 * Hermitbox itself do that.
 */
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_S,
  SECOND_MS,
} from '../../../control/src/durations.ts'

const MIB = 1024 * 1024

export const limits = {
  /** The sandbox's memory ceiling. One unit of the host (512 MiB unless the
   * host sets another unit), which a sandbox counts against the host only
   * while it is awake. */
  memoryMb: 512,
  /** Processes and threads in the sandbox. */
  pids: 128,
  /** Ports the agent may give a URL; Hermitbox reserves them at creation. */
  ports: 3,
  /** Hermitbox sleeps the sandbox after this long with no command and no
   * request to one of its URLs; the next of either wakes it. */
  idleS: 30,
  /** The longest one command may run. */
  commandS: 30,
  /** How long a server started by the agent has to answer on its port. */
  serveS: 20,
  /** The largest file one command may write (the shell's `ulimit -f`). */
  fileBytes: 64 * MIB,
  /** What the sandbox's `/data` may hold after an answer before the agent
   * ends: a bound on the host's disk however the agent is asked to fill it. */
  dataBytes: 256 * MIB,
  /** How much of a command's output, or of any tool's answer, goes back to
   * the model and to the page. */
  outputChars: 4000,
  /** An agent and its sandbox are deleted this long after its last message. */
  lifetimeMs: DAY_MS,
  /** How long one model call may take before the answer ends with an error. */
  modelCallMs: 60 * SECOND_MS,
  /** How long one answer may take in all, its model calls and commands together. */
  turnMs: 180 * SECOND_MS,
  /** The longest message a visitor may send. */
  promptChars: 2000,
  /** Messages one agent answers over its life. */
  turns: 20,
  /** Model calls one answer may take (each tool round trip is one). */
  stepsPerTurn: 8,
  /** Agents the whole demo makes in an hour. */
  agentsPerHour: 40,
  /** Agents one address may make in `perAddressWindowMs`. */
  perAddress: 5,
  perAddressWindowMs: HOUR_MS,
  /** Model calls the whole demo makes in `stepWindowMs`. */
  stepsPerDay: 300,
  /** Tokens, in and out, the whole demo spends in `stepWindowMs`; an answer
   * starts only while some are left, and stops taking steps once it has spent
   * `tokensPerTurn`. */
  tokensPerDay: 2_000_000,
  tokensPerTurn: 40_000,
  /** The most tokens one model call may write. */
  outputTokens: 1024,
  /** The conversation the model is given back, as JSON; older turns go first. */
  historyBytes: 48 * 1024,
  stepWindowMs: DAY_MS,
} as const

/** How far an agent's last use must move before its deadline is moved. */
export const RENEW_STEP_MS = MINUTE_S * SECOND_MS

/** The Worker's variables that bound the demo (`wrangler.toml`), each a
 * positive whole number set as a secret at deploy; where one is absent or not
 * such a number, the default in `DEFAULTS` holds. */
export const VARS = {
  /** Agents alive at once across every visitor, awake or asleep. */
  liveAgents: 'AGENT_LIVE_AGENTS',
  /** Agents alive at once from one address. */
  addressAgents: 'AGENT_ADDRESS_AGENTS',
  /** Agents' sandboxes awake at once: each holds one unit of the host. */
  awake: 'AGENT_AWAKE',
  /** Days an agent lives at most from when it was made, however often it is used. */
  maxAgeDays: 'AGENT_MAX_AGE_DAYS',
} as const

const DEFAULTS: Record<keyof typeof VARS, number> = {
  liveAgents: 40,
  addressAgents: 2,
  awake: 3,
  maxAgeDays: 2,
}

export type Bounds = Record<keyof typeof VARS, number> & { maxAgeMs: number }

/** The demo's bounds, from the Worker's variables. */
export function bounds(vars: object): Bounds {
  const read = (key: keyof typeof VARS) => {
    const value = Number((vars as Record<string, unknown>)[VARS[key]])
    return Number.isInteger(value) && value > 0 ? value : DEFAULTS[key]
  }
  const maxAgeDays = read('maxAgeDays')
  return {
    liveAgents: read('liveAgents'),
    addressAgents: read('addressAgents'),
    awake: read('awake'),
    maxAgeDays,
    maxAgeMs: maxAgeDays * DAY_MS,
  }
}

/** When a new agent is deleted unless used, and at the latest (`maxAt`). */
export function deadlines(
  now: number,
  maxAt: number,
): { expiresAt: number; maxAt: number } {
  return { expiresAt: Math.min(now + limits.lifetimeMs, maxAt), maxAt }
}
