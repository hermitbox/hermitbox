// SPDX-License-Identifier: Apache-2.0
/**
 * What one visitor holds, as plain data and pure functions: up to two machines on screen (each a
 * Hermitbox sandbox), the snapshots they took, and the timeline of what happened with each step's
 * time. A rewind or a fork makes a new sandbox from a snapshot, and deleting a sandbox deletes its
 * snapshots, so a sandbox that leaves the screen while it still owns a listed snapshot is kept,
 * stopped, until that snapshot goes. These functions say which sandboxes and snapshots to delete;
 * `session.ts` calls Hermitbox to do it.
 *
 * Not for calling Hermitbox, or for the limits across visitors (`limits.ts`).
 */

import type { SandboxView } from './hermitbox.ts'

/** Machine 1, and machine 2 that a fork opens beside it. */
export type Slot = 1 | 2
export const SLOTS: readonly Slot[] = [1, 2]

export type Machine = {
  slot: Slot
  id: string
  state: SandboxView['state']
  /** The snapshot it was made from, by name, or null for a fresh machine. */
  from: string | null
  /** When a key last reached it, for the idle sleep. */
  usedAt: number
}

export type Snapshot = {
  id: string
  /** `snapshot 3`: what the page calls it. */
  name: string
  /** The sandbox that owns it: deleting that sandbox deletes the snapshot. */
  owner: string
  slot: Slot
  at: number
}

export type EntryKind =
  | 'start'
  | 'snapshot'
  | 'rewind'
  | 'fork'
  | 'sleep'
  | 'wake'
  | 'close'

export type Entry = {
  at: number
  slot: Slot
  kind: EntryKind
  /** What happened, in the page's words. */
  text: string
  /** How long Hermitbox took, when it was asked. */
  ms?: number
  /** For a snapshot entry, its id while the snapshot is kept. */
  snapshot?: string
}

export type Desk = {
  address: string
  createdAt: number
  /** The last visit: a page opened, a key typed or a verb run. */
  visitedAt: number
  /** Snapshots taken so far, to name the next one. */
  taken: number
  machines: Machine[]
  /** Sandboxes off the screen, stopped, kept because they own listed snapshots. */
  keepers: string[]
  snapshots: Snapshot[]
  entries: Entry[]
  /** When this visitor ran each recent verb, for the rate limit. */
  verbs: number[]
  /** When the last open page closed, while none is open. */
  leftAt?: number
}

/** The most entries a timeline shows; older ones drop off the top. */
export const MAX_ENTRIES = 60

export function newDesk(address: string, now: number): Desk {
  return {
    address,
    createdAt: now,
    visitedAt: now,
    taken: 0,
    machines: [],
    keepers: [],
    snapshots: [],
    entries: [],
    verbs: [],
  }
}

export function machine(desk: Desk, slot: Slot) {
  return desk.machines.find((held) => held.slot === slot)
}

export function snapshot(desk: Desk, id: string) {
  return desk.snapshots.find((held) => held.id === id)
}

export function addEntry(desk: Desk, entry: Entry) {
  desk.entries.push(entry)
  if (desk.entries.length > MAX_ENTRIES)
    desk.entries.splice(0, desk.entries.length - MAX_ENTRIES)
}

/** What to delete after a change: snapshots past the limit, and kept sandboxes that no longer
 * own a listed snapshot. */
export type Cleanup = {
  snapshots: { owner: string; id: string }[]
  sandboxes: string[]
}

function owns(desk: Desk, id: string) {
  return desk.snapshots.some((held) => held.owner === id)
}

/** Drops keepers that own nothing listed, and says which. */
function sweep(desk: Desk): string[] {
  const gone = desk.keepers.filter((id) => !owns(desk, id))
  desk.keepers = desk.keepers.filter((id) => owns(desk, id))
  return gone
}

/** Forgets snapshots and says which, keeping their timeline entries without the buttons. */
function forget(desk: Desk, ids: string[]) {
  const dropped = desk.snapshots.filter((held) => ids.includes(held.id))
  desk.snapshots = desk.snapshots.filter((held) => !ids.includes(held.id))
  for (const entry of desk.entries)
    if (entry.snapshot && ids.includes(entry.snapshot)) delete entry.snapshot
  return dropped.map(({ owner, id }) => ({ owner, id }))
}

/** A new snapshot of a machine, named in order. The oldest snapshots past `keep` are dropped. */
export function addSnapshot(
  desk: Desk,
  taken: { id: string; owner: string; slot: Slot; at: number; ms: number },
  keep: number,
): { name: string; cleanup: Cleanup } {
  desk.taken += 1
  const name = `snapshot ${desk.taken}`
  desk.snapshots.push({
    id: taken.id,
    name,
    owner: taken.owner,
    slot: taken.slot,
    at: taken.at,
  })
  addEntry(desk, {
    at: taken.at,
    slot: taken.slot,
    kind: 'snapshot',
    text: name,
    ms: taken.ms,
    snapshot: taken.id,
  })
  const excess = desk.snapshots.length - keep
  const snapshots =
    excess > 0
      ? forget(
          desk,
          desk.snapshots.slice(0, excess).map((held) => held.id),
        )
      : []
  // A snapshot whose owner is gone from the screen and the keepers goes with its owner.
  return { name, cleanup: { snapshots, sandboxes: sweep(desk) } }
}

/** Takes a machine off the screen. Its sandbox is kept, stopped, while it owns a listed
 * snapshot; otherwise it is to be deleted. Returns the sandboxes to delete. */
export function removeMachine(desk: Desk, slot: Slot): Cleanup {
  const held = machine(desk, slot)
  if (!held) return { snapshots: [], sandboxes: [] }
  desk.machines = desk.machines.filter((each) => each.slot !== slot)
  if (owns(desk, held.id)) {
    desk.keepers.push(held.id)
    return { snapshots: [], sandboxes: [] }
  }
  return { snapshots: [], sandboxes: [held.id] }
}

/** Puts a machine in a slot, taking the place of the one there (a rewind). */
export function placeMachine(desk: Desk, next: Machine): Cleanup {
  const cleanup = removeMachine(desk, next.slot)
  desk.machines.push(next)
  desk.machines.sort((a, b) => a.slot - b.slot)
  return cleanup
}

/** Whether a sandbox off the screen must be stopped: it is kept for its snapshots. */
export function kept(desk: Desk, id: string) {
  return desk.keepers.includes(id)
}

/** Every sandbox the visitor holds, on the screen or kept. */
export function sandboxes(desk: Desk) {
  return [...desk.machines.map((held) => held.id), ...desk.keepers]
}

/** When the visitor's machines are deleted: `keepS` after the last visit, `maxAgeS` at most. */
export function keepUntil(
  desk: Desk,
  limits: { keepS: number; maxAgeS: number },
  secondMs: number,
) {
  return Math.min(
    desk.visitedAt + limits.keepS * secondMs,
    desk.createdAt + limits.maxAgeS * secondMs,
  )
}

/** What the page sees: machines, snapshots and the timeline; never a key or a token. */
export function view(desk: Desk | undefined, until: number | null) {
  return {
    keepUntil: until,
    machines: (desk?.machines ?? []).map(({ slot, id, state, from }) => ({
      slot,
      id,
      state,
      from,
    })),
    snapshots: (desk?.snapshots ?? []).map(({ id, name, slot, at }) => ({
      id,
      name,
      slot,
      at,
    })),
    entries: desk?.entries ?? [],
  }
}
