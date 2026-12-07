/**
 * The demo's limits, in one place: what one agent's Linux may use, how long
 * an agent lives, and how much the whole demo does in an hour and a day.
 */
import {
  DAY_MS as DAY,
  HOUR_MS as HOUR,
  MINUTE_MS as MINUTE,
  SECOND_MS as SECOND,
} from '../../../control/src/durations.ts'

const MIB = 1024 * 1024

export const limits = {
  /**
   * Guest memory. Agents share an isolate's 128 MB, beside the agents SDK
   * and the AI SDK, and a sleep right after a wake from a snapshot holds
   * the guest's memory twice more: at 64 MiB, forks then reset the isolate
   * most of the time (L-127); at 48, as in the box demo, 12 of 14 were made
   * and the other 2 refused by name (README.md).
   */
  memoryMiB: 48,
  /** Disk the guest may fill, as stored 4 KiB rows. */
  diskBytes: 128 * MIB,
  /** An agent, its Linux and everything they stored are deleted this long after its last use. */
  lifetimeMs: 24 * HOUR,
  /**
   * The Linux sleeps this long after the agent's last tool call. Short: the
   * machines of this demo can share one isolate's 128 MB, so the fewer are
   * awake at once the better (README.md).
   */
  idleMs: 5 * SECOND,
  /**
   * How long a wake may take: a restore or a boot takes a few seconds. One
   * that takes longer is stuck (README.md, what is rough), and the answer
   * ends with an error.
   */
  wakeMs: 20 * SECOND,
  /** How long a machine has to answer the `true` asked before each tool call. */
  wakeCheckMs: 10 * SECOND,
  /**
   * How long one model call may take. A step takes seconds; a call that never
   * returns once held an answer for minutes (L-143), so it is cut here and
   * the answer ends with an error.
   */
  modelCallMs: 60 * SECOND,
  /** How long one answer may take in all, its model calls and commands together. */
  turnMs: 180 * SECOND,
  /** The longest message a visitor may send the agent. */
  promptChars: 2000,
  /** Messages one agent answers over its life. */
  turns: 20,
  /** Model calls one answer may take (each tool round trip is one). */
  stepsPerTurn: 8,
  /** Agents the whole demo makes in an hour. */
  agentsPerHour: 40,
  /** Agents one address may make in `perAddressWindowMs`. */
  perAddress: 5,
  perAddressWindowMs: HOUR,
  /** Model calls the whole demo makes in `stepWindowMs`. */
  stepsPerDay: 300,
  /**
   * Tokens, in and out, the whole demo spends in `stepWindowMs`; an answer
   * starts only while some are left, and stops taking steps once it has
   * spent `tokensPerTurn`.
   */
  tokensPerDay: 2_000_000,
  tokensPerTurn: 40_000,
  /** The most tokens one model call may write. */
  outputTokens: 1024,
  /** Snapshots one agent's Linux keeps (a fork takes one); a new one drops the oldest. */
  snapshotsKept: 3,
  /** How much of a snapshot's rows one copy step moves into a fork. */
  copyBytes: 4 * MIB,
  /** How long a fork waits for a parent that has just woken from its snapshot: past `idleMs`. */
  forkWaitMs: 8 * SECOND,
  /** Forks one agent may make over its life. */
  forksPerAgent: 3,
  /** The conversation the model is given back, as JSON; older turns are dropped. */
  historyBytes: 48 * 1024,
  stepWindowMs: DAY,
} as const

/** How far an agent's last use must move before its deadline is moved: not on every message. */
export const RENEW_STEP_MS = 60 * SECOND

/** The Worker's variables that bound the demo (`wrangler.toml`), each a positive whole number
 * set as a secret at deploy; where one is absent or not such a number, a small, harmless default
 * from `DEFAULTS` holds. */
export const VARS = {
  /** Agents alive at once across every visitor, forks included. */
  liveAgents: 'AGENT_LIVE_AGENTS',
  /** Days an agent lives at most from when it was made, however often it is used. */
  maxAgeDays: 'AGENT_MAX_AGE_DAYS',
  /** Agents alive at once from one address, forks included. */
  addressAgents: 'AGENT_ADDRESS_AGENTS',
} as const

const DEFAULTS: Record<keyof typeof VARS, number> = {
  liveAgents: 20,
  maxAgeDays: 2,
  addressAgents: 2,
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
    maxAgeDays,
    addressAgents: read('addressAgents'),
    maxAgeMs: maxAgeDays * DAY,
  }
}

/** When a new agent is deleted unless used, and at the latest (`maxAt`, from the gate). */
export function deadlines(
  now: number,
  maxAt: number,
): { expiresAt: number; maxAt: number } {
  return { expiresAt: Math.min(now + limits.lifetimeMs, maxAt), maxAt }
}
