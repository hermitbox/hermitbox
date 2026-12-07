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
   * Guest memory. 64 MiB boots, sleeps and restores beside the agents SDK
   * and the AI SDK in one Durable Object's 128 MB isolate (README.md).
   */
  memoryMiB: 64,
  /** Disk the guest may fill, as stored 4 KiB rows. */
  diskBytes: 128 * MIB,
  /** An agent, its Linux and everything they stored are deleted this long after it was made. */
  lifetimeMs: 15 * MINUTE,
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
  /** Forks one agent may make over its life. */
  forksPerAgent: 3,
  /** The conversation the model is given back, as JSON; older turns are dropped. */
  historyBytes: 48 * 1024,
  stepWindowMs: DAY,
} as const
