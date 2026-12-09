// SPDX-License-Identifier: Apache-2.0
/** What a visitor holds: snapshots named in order and pruned, machines placed and taken away,
 * and the sandboxes kept stopped because they own a listed snapshot. */

import { describe, expect, test } from 'bun:test'
import {
  addEntry,
  addSnapshot,
  type Desk,
  keepUntil,
  kept,
  MAX_ENTRIES,
  type Machine,
  newDesk,
  placeMachine,
  removeMachine,
  sandboxes,
  view,
} from '../src/timeline.ts'

const SECOND = 1000

function box(slot: 1 | 2, id: string): Machine {
  return { slot, id, state: 'running', from: null, usedAt: 0 }
}

function desk(): Desk {
  const held = newDesk('203.0.113.7', 0)
  placeMachine(held, box(1, 'a'))
  return held
}

function snap(held: Desk, id: string, owner = 'a', keep = 6) {
  return addSnapshot(held, { id, owner, slot: 1, at: held.taken, ms: 10 }, keep)
}

describe('snapshots', () => {
  test('are named in order, each with a timeline entry and its button', () => {
    const held = desk()
    expect(snap(held, 's1').name).toBe('snapshot 1')
    expect(snap(held, 's2').name).toBe('snapshot 2')
    expect(held.entries.map((entry) => entry.snapshot)).toEqual(['s1', 's2'])
  })

  test('past the limit, the oldest is deleted and its entry loses the button', () => {
    const held = desk()
    snap(held, 's1', 'a', 2)
    snap(held, 's2', 'a', 2)
    const { name, cleanup } = snap(held, 's3', 'a', 2)
    expect(name).toBe('snapshot 3')
    expect(held.snapshots.map((each) => each.id)).toEqual(['s2', 's3'])
    expect(cleanup).toEqual({
      snapshots: [{ owner: 'a', id: 's1' }],
      sandboxes: [],
    })
    expect(held.entries[0].snapshot).toBeUndefined()
    expect(held.entries[0].text).toBe('snapshot 1')
  })

  test('a kept sandbox goes once none of its snapshots is listed', () => {
    const held = desk()
    snap(held, 's1', 'a', 1)
    placeMachine(held, box(1, 'b'))
    expect(kept(held, 'a')).toBe(true)
    const { cleanup } = snap(held, 's2', 'b', 1)
    expect(cleanup).toEqual({
      snapshots: [{ owner: 'a', id: 's1' }],
      sandboxes: ['a'],
    })
    expect(held.keepers).toEqual([])
  })
})

describe('machines', () => {
  test('a rewind keeps the old sandbox, stopped, while it owns a snapshot', () => {
    const held = desk()
    snap(held, 's1')
    const cleanup = placeMachine(held, { ...box(1, 'b'), from: 'snapshot 1' })
    expect(cleanup.sandboxes).toEqual([])
    expect(held.keepers).toEqual(['a'])
    expect(sandboxes(held)).toEqual(['b', 'a'])
  })

  test('a machine that owns no snapshot is deleted when it is replaced', () => {
    const held = desk()
    expect(placeMachine(held, box(1, 'b')).sandboxes).toEqual(['a'])
    expect(sandboxes(held)).toEqual(['b'])
  })

  test('a fork sits beside machine 1, in slot order', () => {
    const held = desk()
    placeMachine(held, box(2, 'f'))
    expect(held.machines.map((each) => each.slot)).toEqual([1, 2])
    expect(removeMachine(held, 2).sandboxes).toEqual(['f'])
    expect(removeMachine(held, 2).sandboxes).toEqual([])
  })
})

describe('the timeline', () => {
  test('keeps the latest entries only', () => {
    const held = desk()
    for (let at = 0; at < MAX_ENTRIES + 5; at += 1)
      addEntry(held, { at, slot: 1, kind: 'wake', text: 'woke' })
    expect(held.entries).toHaveLength(MAX_ENTRIES)
    expect(held.entries[0].at).toBe(5)
  })

  test('is kept a day after the last visit, never past the oldest age', () => {
    const held = desk()
    const limits = { keepS: 100, maxAgeS: 250 }
    held.visitedAt = 50 * SECOND
    expect(keepUntil(held, limits, SECOND)).toBe(150 * SECOND)
    held.visitedAt = 200 * SECOND
    expect(keepUntil(held, limits, SECOND)).toBe(250 * SECOND)
  })

  test('the page sees machines, snapshots and entries, and no owner', () => {
    const held = desk()
    snap(held, 's1')
    const seen = view(held, 9)
    expect(seen.keepUntil).toBe(9)
    expect(seen.snapshots).toEqual([
      { id: 's1', name: 'snapshot 1', slot: 1, at: 0 },
    ])
    expect(JSON.stringify(seen)).not.toContain('owner')
    expect(view(undefined, null).machines).toEqual([])
  })
})
