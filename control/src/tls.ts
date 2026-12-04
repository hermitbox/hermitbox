// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * TLS 1.3 and post-quantum key-exchange settings shared by the control plane,
 * the edge and the CLI. Fleet links where both ends are Hermitbox require
 * hybrid X25519MLKEM768 alone; public HTTPS fronts prefer it and allow only
 * P-384 as a classical fallback for older clients.
 */
import { constants } from 'node:crypto'

/** TLS 1.3 only, hybrid X25519MLKEM768 key exchange and ML-DSA-65 certificates alone (both ends Hermitbox). */
export const FLEET_TLS = {
  minVersion: 'TLSv1.3',
  ecdhCurve: 'X25519MLKEM768',
  sigalgs: 'mldsa65',
} as const

/** Public HTTPS front TLS 1.3 key-exchange groups: X25519MLKEM768 first, P-384 fallback only. */
export const PUBLIC_TLS_CURVES = 'X25519MLKEM768:P-384'

/** Caddy's lowercase curve names matching PUBLIC_TLS_CURVES. */
export const CADDY_TLS_CURVES = ['x25519mlkem768', 'secp384r1'] as const

/** BoringSSL/OpenSSL option bitmask that disables every TLS version older than TLS 1.3. */
export const TLS13_ONLY_OPTIONS =
  constants.SSL_OP_NO_TLSv1 |
  constants.SSL_OP_NO_TLSv1_1 |
  constants.SSL_OP_NO_TLSv1_2
