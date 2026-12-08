// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The token an operator gives a new host, and the line it is pasted in (docs/fleet-operations.md,
 * "Adding a node"). The token is `bk1.` and base64url JSON: the node endpoint's URL (`u`), the
 * sha256 of the fleet CA as that endpoint serves it (`h`), the deployment (`d`), the one-time
 * secret (`s`) and, for a token that re-enrolls a node, that node's id (`n`). Only the secret is
 * stored, hashed, and looked up at enrollment, as a bare token always was; the region, labels and
 * the node to re-enroll stay on the token's row, and decide. `n` only lets `hermitboxd join` tell
 * the host it is pasted on apart from another node's.
 *
 * hermitboxd reads the same form in src/fleet/token.rs in hermitbox/hermitbox.
 */

import { createHash } from 'node:crypto'

export const JOIN_TOKEN_PREFIX = 'bk1.'
export const JOIN_TOKEN_VERSION = 1
export const JOIN_TOKEN_HASH_ALG = 'sha256'

/** What a host needs to find the control plane and trust it before anything else. */
export interface JoinPoint {
  /** The node endpoint, as hosts reach it: `https://host:port`. */
  url: string
  caPem: string
  deployment: string
}

/**
 * sha256 of the CA certificate, byte for byte as `/fleet/v1/ca.pem` serves it, so `sha256sum -c`
 * can check it on a host with nothing else installed.
 */
export const caSha256 = (caPem: string) =>
  createHash('sha256').update(caPem).digest('hex')

export function joinToken(
  join: JoinPoint,
  secret: string,
  node?: string,
): string {
  const payload = {
    v: JOIN_TOKEN_VERSION,
    alg: JOIN_TOKEN_HASH_ALG,
    u: join.url,
    h: caSha256(join.caPem),
    d: join.deployment,
    s: secret,
    ...(node ? { n: node } : {}),
  }
  return `${JOIN_TOKEN_PREFIX}${Buffer.from(JSON.stringify(payload)).toString('base64url')}`
}

/** What enrollment looks up: a join token's secret, or a bare token whole. */
export function secretOf(token: string): string {
  if (!token.startsWith(JOIN_TOKEN_PREFIX)) return token
  try {
    const payload = JSON.parse(
      Buffer.from(
        token.slice(JOIN_TOKEN_PREFIX.length),
        'base64url',
      ).toString(),
    )
    return typeof payload?.s === 'string' ? payload.s : token
  } catch {
    return token
  }
}

/**
 * The locally installed CLI verifies release-signed bootstrap bytes before execution. The fleet
 * CA authenticates transport only; it cannot authorize host code. Install the CLI independently.
 */
/** Where `hermitbox node join` and the node preset read the token: an environment no other account reads. */
export const JOIN_TOKEN_ENV = 'HERMITBOX_JOIN_TOKEN'

/**
 * The line that joins a host, which keeps the token out of every process's arguments. An operator
 * pastes the `sudo` form: `export` is the shell's own and sudo keeps the variable through
 * `--preserve-env`. `sudo HERMITBOX_JOIN_TOKEN=… hermitbox` would put the token in sudo's arguments, which
 * every account can read while the join runs. A script that already runs as root takes `root`.
 */
export function joinCommand(
  _join: JoinPoint,
  token: string,
  as: 'sudo' | 'root' = 'sudo',
): string {
  const quoted = `'${token.replaceAll("'", "'\\''")}'`
  return as === 'root'
    ? `${JOIN_TOKEN_ENV}=${quoted} hermitbox node join`
    : `export ${JOIN_TOKEN_ENV}=${quoted} && sudo --preserve-env=${JOIN_TOKEN_ENV} hermitbox node join`
}
