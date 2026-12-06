/**
 * The demo's limits, in one place: what one machine may use, how long a
 * sign-in's machines live, and how many the whole demo makes in an hour.
 */
import {
  HOUR_MS as HOUR,
  MINUTE_MS as MINUTE,
  SECOND_MS as SECOND,
} from '../../../control/src/durations.ts'
import { SDK_DEFAULTS } from '../../../sdk/typescript/src/generated/defaults.ts'

const MIB = 1024 * 1024

export const limits = {
  /** Guest memory, as in the agent example: it restores within one isolate. */
  memoryMiB: 64,
  /** Disk the guest may fill, as stored 4 KiB rows; each snapshot copies it. */
  diskBytes: 64 * MIB,
  /** A sign-in's machines, forks included, and their rows are deleted this long after it. */
  lifetimeMs: HOUR,
  /** A machine no tool has used for this long sleeps into SQLite. */
  idleMs: 20 * SECOND,
  /**
   * A machine's kernel runs at most this long in all (sleeping doesn't
   * count); then it sleeps and stays asleep. With `signInsPerHour` and
   * `machinesPerSignIn`, this bounds what the demo can keep running.
   */
  awakeMs: 10 * MINUTE,
  /** Snapshots one machine keeps; a new one drops the oldest. */
  snapshots: 3,
  /** Machines one sign-in may have: its own and its forks. */
  machinesPerSignIn: 4,
  /** Sign-ins (each a machine) the whole demo takes in an hour. */
  signInsPerHour: 40,
  /** Sign-ins one address may make in `perAddressWindowMs`. */
  perAddress: 5,
  perAddressWindowMs: HOUR,
  /** A command's time limit and output bound: the SDK's. */
  runTimeoutMs: SDK_DEFAULTS.runTimeoutSeconds * SDK_DEFAULTS.secondMs,
  outputBytes: SDK_DEFAULTS.fileChunkBytes,
  /** The largest file a write takes: the SDK's. */
  writeBytes: SDK_DEFAULTS.captureBytes,
  /** How much of a snapshot's rows one copy step moves between machines. */
  copyBytes: 4 * MIB,
} as const
