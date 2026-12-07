// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Tests the Git pkt-lines the Worker reads and writes: ref updates, report
 * lines, progress and refusals. Not for the push's limits or the hand-off to
 * Artifacts (`git.ts`).
 */
import { describe, expect, test } from 'bun:test'
import {
  BAND,
  concat,
  FLUSH,
  pkt,
  progress,
  pushedBranch,
  readAnswer,
  readLines,
  readUpdates,
  refusal,
} from '../src/pkt.ts'

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const OLD = '0'.repeat(40)
const NEW = 'a'.repeat(40)

describe('pkt-lines', () => {
  test('a line counts its own four digits', () => {
    expect(text(pkt('hello\n'))).toBe('000ahello\n')
  })

  test('a progress line goes on channel 2', () => {
    const line = progress('ready')
    expect(line[4]).toBe(BAND.progress)
    expect(text(line.subarray(5))).toBe('ready\n')
  })

  test('reading stops at the flushes asked for', () => {
    const bytes = concat([pkt('a'), FLUSH, pkt('b'), FLUSH])
    const { lines, end } = readLines(bytes, 1)
    expect(lines).toHaveLength(2)
    expect(end).toBe(9)
  })

  test('a broken length ends the read', () => {
    expect(readLines(new TextEncoder().encode('zzzzhello')).lines).toEqual([])
  })
})

describe('a push request', () => {
  const head = concat([
    pkt(`${OLD} ${NEW} refs/heads/main\0report-status side-band-64k\n`),
    pkt(`${NEW} ${OLD} refs/heads/old\n`),
    FLUSH,
    new TextEncoder().encode('PACK'),
  ])

  test('gives its updates and capabilities', () => {
    const { updates, capabilities } = readUpdates(head)
    expect(updates).toEqual([
      { old: OLD, new: NEW, ref: 'refs/heads/main' },
      { old: NEW, new: OLD, ref: 'refs/heads/old' },
    ])
    expect([...capabilities]).toEqual(['report-status', 'side-band-64k'])
  })

  test('names the branch it moves, not one it deletes', () => {
    const { updates } = readUpdates(head)
    expect(pushedBranch(updates)?.ref).toBe('refs/heads/main')
    expect(pushedBranch(updates.slice(1))).toBeUndefined()
    expect(
      pushedBranch([{ old: OLD, new: NEW, ref: 'refs/tags/v1' }]),
    ).toBeUndefined()
  })
})

describe('an answer', () => {
  const report = concat([
    pkt('unpack ok\n'),
    pkt('ok refs/heads/main\n'),
    pkt('ng refs/heads/x stale\n'),
    FLUSH,
  ])

  test('is read from channel 1 between progress lines', () => {
    const bytes = concat([
      progress('working'),
      pkt(concat([new Uint8Array([BAND.data]), report])),
      FLUSH,
    ])
    const answer = readAnswer(bytes)
    expect(answer.unpacked).toBe(true)
    expect(answer.report).toContain('ok refs/heads/main')
    expect(answer.refused).toEqual(['ng refs/heads/x stale'])
    expect(answer.frames).toHaveLength(2)
  })

  test('a refusal reads back as refused, with its reason', () => {
    const updates = [{ old: OLD, new: NEW, ref: 'refs/heads/main' }]
    for (const sideband of [true, false]) {
      const bytes = refusal(updates, 'too big', sideband)
      const answer = sideband
        ? readAnswer(concat([bytes, FLUSH]))
        : {
            refused: readLines(bytes)
              .lines.flatMap((l) => (l.flush ? [] : [text(l.payload).trim()]))
              .filter((l) => l.startsWith('ng ')),
          }
      expect(answer.refused).toEqual(['ng refs/heads/main too big'])
    }
  })
})
