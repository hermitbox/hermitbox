// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/** handle test behavior and its local regression coverage. */

import { describe, expect, test } from 'bun:test'
import {
  decodeHandle,
  decodeSnapshot,
  encodeHandle,
  encodeSnapshot,
  type FleetRef,
} from '../src/handle.ts'

const ref: FleetRef = {
  deployment: 'test',
  key: '5b0f3c1e-0000-4000-8000-000000000001',
  node: 'b1c2d3e4-0000-4000-8000-000000000002',
  nodeName: 'node-a',
  epoch: 3,
  region: 'eu',
  edgeHost: '10.0.0.10',
  controlHost: '10.0.0.10',
  ports: { game: 30001, rcon: 30002 },
}

describe('fleet handles', () => {
  test('round-trip, and change when the epoch does', () => {
    const handle = encodeHandle(ref)
    expect(handle.startsWith('fleet:v1:')).toBe(true)
    expect(decodeHandle(handle)).toEqual(ref)
    expect(encodeHandle({ ...ref, epoch: 4 })).not.toBe(handle)
  })

  test("refuse another runtime's handle, and a malformed one", () => {
    expect(() => decodeHandle('docker:v1:e30')).toThrow(
      'not issued by the fleet runtime',
    )
    expect(() => decodeHandle('fleet:v1:bm90IGpzb24')).toThrow('Malformed')
    expect(() =>
      decodeHandle(
        `fleet:v1:${Buffer.from('{"key":1}').toString('base64url')}`,
      ),
    ).toThrow('Malformed')
  })

  test('a resting server’s handle names no node', () => {
    const resting = encodeHandle({
      ...ref,
      node: null,
      nodeName: null,
      edgeHost: null,
      controlHost: null,
    })
    expect(decodeHandle(resting).node).toBeNull()
  })

  test('snapshots name the copy and the epoch it was taken at', () => {
    const snap = {
      deployment: 'test',
      key: ref.key,
      archive: '9d6b1f3a-0000-4000-8000-000000000003',
      epoch: 3,
    }
    const handle = encodeSnapshot(snap)
    expect(handle.startsWith('fleet-snap:v1:')).toBe(true)
    expect(decodeSnapshot(handle)).toEqual(snap)
    expect(() => decodeSnapshot(encodeHandle(ref))).toThrow(
      'not issued by the fleet runtime',
    )
  })

  test('refuse padded, non-alphabet, and non-canonical base64url payloads', () => {
    const alphabet =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const flipLowBit = (token: string, prefix: string) => {
      const raw = token.slice(prefix.length)
      const tail = raw.at(-1) ?? ''
      const alt = alphabet[alphabet.indexOf(tail) ^ 1]
      return `${prefix}${raw.slice(0, -1)}${alt}`
    }

    const paddedHandle = encodeHandle(ref)
    const paddedSnap = encodeSnapshot({
      deployment: 'test',
      key: ref.key,
      archive: '9d6b1f3a-0000-4000-8000-000000000003',
      epoch: 3,
    })

    for (const [decode, sample, prefix] of [
      [
        decodeHandle,
        paddedHandle.slice('fleet:v1:'.length).length % 4 !== 0
          ? paddedHandle
          : encodeHandle({ ...ref, deployment: 'test-x' }),
        'fleet:v1:',
      ],
      [
        decodeSnapshot,
        paddedSnap.slice('fleet-snap:v1:'.length).length % 4 !== 0
          ? paddedSnap
          : encodeSnapshot({
              deployment: 'test-x',
              key: ref.key,
              archive: '9d6b1f3a-0000-4000-8000-000000000003',
              epoch: 3,
            }),
        'fleet-snap:v1:',
      ],
    ] as const) {
      expect(() => decode(`${sample}=`)).toThrow('Malformed')
      expect(() => decode(`${sample} `)).toThrow('Malformed')
      expect(() => decode(`${sample}+/`)).toThrow('Malformed')
      expect(() => decode(flipLowBit(sample, prefix))).toThrow('Malformed')
    }
  })

  test('enforce TCP/UDP port range 1..65535 on decoded fleet handles', () => {
    const valid = { ...ref, ports: { min: 1, max: 65535 } }
    expect(decodeHandle(encodeHandle(valid))).toEqual(valid)

    for (const port of [0, -1, 65536]) {
      expect(() =>
        decodeHandle(encodeHandle({ ...ref, ports: { bad: port } })),
      ).toThrow()
    }
  })

  test('require non-empty ids in encoded and decoded fleet and snapshot handles', () => {
    const snap = {
      deployment: ref.deployment,
      key: ref.key,
      archive: '9d6b1f3a-0000-4000-8000-000000000003',
      epoch: 3,
    }
    const rawHandle = (value: object) =>
      `fleet:v1:${Buffer.from(JSON.stringify(value)).toString('base64url')}`
    const rawSnap = (value: object) =>
      `fleet-snap:v1:${Buffer.from(JSON.stringify(value)).toString('base64url')}`

    for (const bad of [{ deployment: '' }, { key: '' }]) {
      expect(() => encodeHandle({ ...ref, ...bad })).toThrow()
      expect(() => decodeHandle(rawHandle({ ...ref, ...bad }))).toThrow()
    }

    for (const bad of [{ deployment: '' }, { key: '' }, { archive: '' }]) {
      expect(() => encodeSnapshot({ ...snap, ...bad })).toThrow()
      expect(() => decodeSnapshot(rawSnap({ ...snap, ...bad }))).toThrow()
    }
  })
})
