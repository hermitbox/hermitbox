/**
 * The demo's limits, in one place: what one machine may use, how long it
 * lives, and how many the whole demo runs at once.
 */
import {
  HOUR_MS as HOUR,
  MINUTE_MS as MINUTE,
  SECOND_MS as SECOND,
} from '../../../control/src/durations.ts'

const MIB = 1024 * 1024

export const limits = {
  /**
   * Guest memory. The Durable Object's isolate has 128 MB in all, and a wake
   * holds the guest's memory twice (the snapshot and the running kernel):
   * 64 boots and sleeps, but its restore is over the limit (README.md).
   */
  memoryMiB: 48,
  /** Disk the guest may fill, as stored 4 KiB rows. */
  diskBytes: 128 * MIB,
  /** A machine and everything it stored are deleted this long after it was made. */
  lifetimeMs: 15 * MINUTE,
  /** With a tab open, a machine nobody types in is put to sleep after this long. */
  idleMs: 20 * SECOND,
  /** With no tab open, it sleeps after this long. */
  unwatchedMs: 5 * SECOND,
  /** The largest keystroke message taken (a paste). */
  inputBytes: 4096,
  /**
   * A machine's kernel runs at most this long in all, over its whole life;
   * then it sleeps and stays asleep. With `boxesPerHour`, this bounds what
   * the demo can keep running however it is used.
   */
  awakeMs: 3 * MINUTE,
  /** Machines the whole demo makes in an hour. */
  boxesPerHour: 40,
  /**
   * Pages one machine may fetch through the browser Worker (`hbx browse`,
   * `hbx shot`) over its life; with `boxesPerHour`, the demo's pages an hour.
   */
  pagesPerBox: 20,
  /** How long `hbx browse` waits for the browser Worker (its own deadline is 15 s). */
  browseTimeoutMs: 20 * SECOND,
  /** Machines one address may make in `perAddressWindowMs`. */
  perAddress: 5,
  perAddressWindowMs: HOUR,
} as const
