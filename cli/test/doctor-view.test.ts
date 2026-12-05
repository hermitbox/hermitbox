// SPDX-License-Identifier: AGPL-3.0-only
/** Doctor on a terminal groups the probe's measurements: one entry per action, why in one line,
 * a tick and nothing more for what is on. */
import { expect, test } from 'bun:test'
import type { HostProbe } from '../../deploy/host-probe.ts'
import { applicable, doctorLines } from '../src/doctor-view.ts'

const fine = {
  state: 'on' as const,
  evidence: 'ok',
  action: 'No action needed',
}
const engine = 'Start a Docker-compatible engine'
const probe: HostProbe = {
  architecture: 'x86_64',
  cLibrary: 'glibc 2.39',
  landlockAbi: 7,
  tiers: {
    process: fine,
    container: { state: 'off', evidence: 'no engine', action: engine },
  },
  capabilities: {
    landlock: fine,
    docker: { state: 'off', evidence: 'Socket not found: /a', action: engine },
    podman: { state: 'off', evidence: 'Socket not found: /b', action: engine },
    'host-firewall': {
      state: 'unknown',
      evidence: 'Operation not permitted\nnetlink: cache initialization failed',
      action: 'Run as root',
    },
  },
}

test('doctor groups what one action turns on and keeps what is on to a tick', () => {
  const text = doctorLines(probe, {
    live: true,
    color: 'none',
    width: 80,
  }).join('\n')
  expect(text).toContain('hermitbox doctor')
  expect(text).toContain('x86_64 · glibc 2.39 · Landlock ABI 7')
  expect(text).toContain('✓ process')
  expect(text).toContain('✗ container')
  expect(text).toContain('✗ docker, podman')
  expect(text.split(`→ ${engine}`)).toHaveLength(3)
  expect(text).toContain('? host-firewall  unknown')
  expect(text).toContain('Operation not permitted')
  expect(text).not.toContain('netlink')
  expect(text).not.toContain('No action needed')
  expect(text).toContain('✓ landlock')
  expect(text).toContain('1 of 4 on')
  expect(text).toContain('hermitbox doctor --verbose')
  expect(text).not.toContain('\x1b[')
})

test('doctor colours and draws the mark only where colour is wanted', () => {
  const text = doctorLines(probe, {
    live: true,
    color: 'truecolor',
    width: 80,
  }).join('\n')
  expect(text).toContain('\x1b[')
  expect(text).toContain('▀')
})

test('a server install leaves out what only a user session needs', () => {
  const withSession = {
    ...probe,
    capabilities: {
      ...probe.capabilities,
      linger: {
        state: 'off' as const,
        evidence: 'absent',
        action: 'Run loginctl',
      },
      'user-session': {
        state: 'off' as const,
        evidence: 'absent',
        action: 'Start one',
      },
    },
  }
  const style = { live: true, color: 'none' as const, width: 80 }
  expect(
    doctorLines(applicable(withSession, false), style).join('\n'),
  ).toContain('linger')
  const server = doctorLines(applicable(withSession, true), style).join('\n')
  expect(server).not.toContain('linger')
  expect(server).not.toContain('user-session')
  expect(server).toContain('docker, podman')
})
