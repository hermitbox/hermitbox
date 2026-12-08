// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for `ContainerBackend` capability validation (`assertBackendSupports`)
 * and IP/CIDR egress detection (`isIpOrCidr`). Does not exercise any concrete
 * container runtime or network backend.
 */

import { describe, expect, test } from 'bun:test'
import {
  assertBackendSupports,
  type ContainerBackendCapabilities,
  ContainerBackendError,
  isIpOrCidr,
} from '../src/backend.ts'

const CONTAINER_ONLY: ContainerBackendCapabilities = {
  engine: 'cloudflare',
  rootless: true,
  isolations: ['container'],
  guarantees: {
    'memory-limit': true,
    'cpu-limit': true,
    'private-network': true,
    'private-pids': true,
    'host-firewall': true,
    'own-kernel': false,
    'memory-sleep': false,
    'separate-users': false,
    'browser-sandbox': false,
  },
  localBinds: false,
  arbitraryImages: false,
  tools: [],
  egress: 'hostname-proxy',
  snapshots: 'directory-backup',
  exec: true,
  pty: true,
  tcpPorts: true,
  inactivitySleep: true,
}

describe('ContainerBackend capability policy', () => {
  test('isIpOrCidr recognizes IPv4, IPv6, and CIDR ranges', () => {
    expect(isIpOrCidr('10.0.0.1')).toBe(true)
    expect(isIpOrCidr('192.168.1.0/24')).toBe(true)
    expect(isIpOrCidr('2001:db8::/32')).toBe(true)
    expect(isIpOrCidr('registry.npmjs.org')).toBe(false)
    expect(isIpOrCidr('*.pypi.org')).toBe(false)
  })

  test('refuses unsupported isolation tiers instead of downgrading silently', () => {
    for (const isolation of ['vm', 'gvisor', 'process', 'wasm'] as const) {
      let caught: unknown
      try {
        assertBackendSupports(CONTAINER_ONLY, {
          id: 'sb-1',
          generation: 1,
          isolation,
        })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ContainerBackendError)
      expect((caught as ContainerBackendError).code).toBe(
        'unsupported_isolation',
      )
      expect((caught as ContainerBackendError).missing).toBe(isolation)
    }
  })

  test('refuses unsupported guarantees by name', () => {
    for (const guarantee of [
      'own-kernel',
      'memory-sleep',
      'separate-users',
      'browser-sandbox',
    ] as const) {
      let caught: unknown
      try {
        assertBackendSupports(CONTAINER_ONLY, {
          id: 'sb-2',
          generation: 1,
          isolation: 'container',
          requiredGuarantees: [guarantee],
        })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ContainerBackendError)
      expect((caught as ContainerBackendError).code).toBe(
        'unsupported_guarantee',
      )
      expect((caught as ContainerBackendError).missing).toBe(guarantee)
    }
  })

  test('refuses local bind mounts, missing tools, CIDR egress rules, and unsupported snapshots', () => {
    expect(() =>
      assertBackendSupports(CONTAINER_ONLY, {
        id: 'sb-binds',
        generation: 1,
        localBinds: [{ hostPath: '/tmp', containerPath: '/data' }],
      }),
    ).toThrow(/host bind mounts/)

    expect(() =>
      assertBackendSupports(CONTAINER_ONLY, {
        id: 'sb-tools',
        generation: 1,
        requiredTools: ['desktop'],
      }),
    ).toThrow(/desktop/)

    expect(() =>
      assertBackendSupports(CONTAINER_ONLY, {
        id: 'sb-cidr',
        generation: 1,
        egress: { allow: ['10.0.0.0/8'] },
      }),
    ).toThrow(/10\.0\.0\.0\/8/)

    expect(() =>
      assertBackendSupports(
        { ...CONTAINER_ONLY, snapshots: 'none' },
        { id: 'sb-snap', generation: 1, snapshotId: 'snap-1' },
      ),
    ).toThrow(/snapshots/)

    expect(() =>
      assertBackendSupports(
        { ...CONTAINER_ONLY, egress: 'none' },
        { id: 'sb-net', generation: 1, network: 'none' },
      ),
    ).toThrow(/disable outbound network access/)
  })

  test('accepts supported container requests with hostname egress allowlist', () => {
    expect(() =>
      assertBackendSupports(CONTAINER_ONLY, {
        id: 'sb-ok',
        generation: 1,
        isolation: 'container',
        requiredGuarantees: [
          'memory-limit',
          'cpu-limit',
          'private-network',
          'private-pids',
          'host-firewall',
        ],
        egress: { allow: ['registry.npmjs.org', '*.pypi.org'] },
      }),
    ).not.toThrow()
  })
})
