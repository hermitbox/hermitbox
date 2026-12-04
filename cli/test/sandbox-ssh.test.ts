// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Unit tests for CLI sandbox SSH transport policy: hybrid post-quantum key exchange and
 * ECDSA P-384 host/user key enforcement, refusing classical-only KEX and Ed25519/P-256 keys.
 */

import { expect, test } from 'bun:test'
import {
  connectSsh,
  SSH_KEY_ALGORITHM,
  selectPqKex,
  sshClientArgs,
} from '../src/sandbox-ssh.ts'

test('selectPqKex prefers ML-KEM hybrid, keeps sntrup hybrid, and refuses classical-only KEX', () => {
  expect(
    selectPqKex([
      'curve25519-sha256',
      'sntrup761x25519-sha512@openssh.com',
      'sntrup761x25519-sha512',
      'mlkem768x25519-sha256',
    ]),
  ).toBe(
    'mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com',
  )
  expect(
    selectPqKex(['curve25519-sha256', 'sntrup761x25519-sha512@openssh.com']),
  ).toBe('sntrup761x25519-sha512@openssh.com')
  expect(() =>
    selectPqKex([
      'curve25519-sha256',
      'ecdh-sha2-nistp256',
      'ecdh-sha2-nistp384',
    ]),
  ).toThrow('post-quantum key exchange')
})

test('sshClientArgs enforces PQ KEX and ECDSA P-384 host and client key algorithms', () => {
  const args = sshClientArgs(
    {
      id: 'lease-1',
      host: '127.0.0.1',
      port: 2222,
      user: 'hermitbox',
      transport: 'tcp',
    },
    '/tmp/agent',
    '/tmp/known_hosts',
    'sntrup761x25519-sha512@openssh.com',
    ['uname'],
  )
  expect(args).toContain('KexAlgorithms=sntrup761x25519-sha512@openssh.com')
  expect(args).toContain(`HostKeyAlgorithms=${SSH_KEY_ALGORITHM}`)
  expect(args).toContain(`PubkeyAcceptedAlgorithms=${SSH_KEY_ALGORITHM}`)
})

test('connectSsh refuses Ed25519 and ECDSA P-256 host keys before spawning ssh', async () => {
  for (const hostKey of ['ssh-ed25519 AAAA', 'ecdsa-sha2-nistp256 AAAA']) {
    await expect(
      connectSsh(
        {
          id: 'lease-1',
          host: '127.0.0.1',
          port: 2222,
          user: 'hermitbox',
          key: 'PRIVATE',
          hostKey,
          transport: 'tcp',
        },
        [],
      ),
    ).rejects.toThrow(`expected ${SSH_KEY_ALGORITHM}`)
  }
})
