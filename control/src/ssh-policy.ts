// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Post-quantum SSH key-exchange and host/client key algorithm constants shared
 * by the control plane and the CLI without pulling control runtime code into
 * the CLI binary.
 */

/** Public-key algorithm accepted for sandbox SSH host and user keys. */
export const SSH_KEY_ALGORITHM = 'ecdsa-sha2-nistp384'

/** Pattern matching a single OpenSSH public host key for SSH_KEY_ALGORITHM. */
export const SSH_HOST_KEY_PATTERN = new RegExp(
  `^${SSH_KEY_ALGORITHM} [A-Za-z0-9+/=]+$`,
)

/** Hybrid post-quantum SSH key-exchange algorithms in preference order. */
export const SSH_PQ_KEX_ALGORITHMS = [
  'mlkem768x25519-sha256',
  'sntrup761x25519-sha512',
  'sntrup761x25519-sha512@openssh.com',
] as const
