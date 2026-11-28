// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Who may write to the input mirror: a GitHub Actions OIDC token, verified here with WebCrypto,
 * from a run of main of hermitbox/hermitbox started by a push or a dispatch. No credential is
 * stored anywhere: GitHub signs each run's token and its published keys decide.
 *
 * Not for reading (anyone may read; the digest decides what a reader keeps) or for the bytes'
 * own check (`index.ts`).
 */
import { MINUTE_MS, MINUTE_S } from '../../../control/src/durations.ts'

/** What a token must say, and where its issuer publishes the keys that sign it. */
export interface Policy {
  issuer: string
  jwks: string
  audience: string
  repository: string
  ref: string
  events: readonly string[]
  /** How far a runner's clock may be from this one, in seconds. */
  leewaySeconds: number
}

const GITHUB_ACTIONS = 'https://token.actions.githubusercontent.com'

export const POLICY: Policy = {
  issuer: GITHUB_ACTIONS,
  // GitHub's OIDC discovery document names this key set (GITHUB_ACTIONS/.well-known/openid-configuration).
  jwks: `${GITHUB_ACTIONS}/.well-known/jwks`,
  audience: 'https://cache.hermitbox.dev',
  repository: 'hermitbox/hermitbox',
  ref: 'refs/heads/main',
  events: ['push', 'workflow_dispatch'],
  leewaySeconds: MINUTE_S,
}

/** Keys are fetched again after this long, or sooner for a key id not yet seen. */
const KEYS_KEPT_MS = 10 * MINUTE_MS
/** An unknown key id refetches the set at most this often, so forged ids can't flood GitHub. */
const REFETCH_AFTER_MS = MINUTE_MS

/** Why a token was refused: `unauthenticated` when it proves nothing, `forbidden` when it proves another run. */
export class Refused extends Error {
  constructor(
    readonly reason: 'unauthenticated' | 'forbidden',
    message: string,
  ) {
    super(message)
  }
}

interface Jwk {
  kid?: string
  kty?: string
  n?: string
  e?: string
}

type Claims = Record<string, unknown>

const ALGORITHM = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const

function base64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Refused('unauthenticated', 'Token is not base64url')
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4)
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0))
}

function json(text: string): Claims {
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(base64url(text)))
  } catch (error) {
    if (error instanceof Refused) throw error
    throw new Refused('unauthenticated', 'Token part is not JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Refused('unauthenticated', 'Token part is not an object')
  }
  return value as Claims
}

/** The issuer's signing keys, by key id, kept for a while and fetched again for an unknown id. */
export class Keys {
  #keys = new Map<string, CryptoKey>()
  #fetchedAt = Number.NEGATIVE_INFINITY

  constructor(
    readonly url: string,
    readonly fetcher: (url: string) => Promise<Response> = (url) => fetch(url),
    readonly now: () => number = Date.now,
  ) {}

  async key(kid: string): Promise<CryptoKey> {
    const age = this.now() - this.#fetchedAt
    if (age > KEYS_KEPT_MS || (!this.#keys.has(kid) && age > REFETCH_AFTER_MS)) await this.#fetch()
    const key = this.#keys.get(kid)
    if (!key) throw new Refused('unauthenticated', 'Token is signed with an unknown key')
    return key
  }

  async #fetch() {
    const response = await this.fetcher(this.url)
    if (!response.ok) throw new Error(`Signing keys unavailable: ${response.status}`)
    const { keys } = (await response.json()) as { keys?: Jwk[] }
    const found = new Map<string, CryptoKey>()
    for (const jwk of keys ?? []) {
      if (jwk.kty !== 'RSA' || !jwk.kid || !jwk.n || !jwk.e) continue
      const material = { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }
      found.set(jwk.kid, await crypto.subtle.importKey('jwk', material, ALGORITHM, false, ['verify']))
    }
    this.#keys = found
    this.#fetchedAt = this.now()
  }
}

function claim(claims: Claims, name: string, expected: string | readonly string[]) {
  const value = claims[name]
  const allowed = typeof expected === 'string' ? [expected] : expected
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Refused('forbidden', `Token's ${name} is not ${allowed.join(' or ')}`)
  }
}

function time(claims: Claims, name: string): number {
  const value = claims[name]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Refused('unauthenticated', `Token has no ${name}`)
  }
  return value
}

/** The claims of token, once its signature, issuer, audience, times and run all check out. */
export async function verify(token: string, keys: Keys, policy: Policy = POLICY): Promise<Claims> {
  const parts = token.split('.')
  if (parts.length !== 3) throw new Refused('unauthenticated', 'Not a signed JWT')
  const [encodedHeader, encodedClaims, signature] = parts
  const header = json(encodedHeader)
  if (header.alg !== 'RS256') throw new Refused('unauthenticated', 'Token is not signed with RS256')
  if (typeof header.kid !== 'string') throw new Refused('unauthenticated', 'Token names no key')
  const key = await keys.key(header.kid)
  const signed = new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`)
  if (!(await crypto.subtle.verify(ALGORITHM, key, base64url(signature), signed))) {
    throw new Refused('unauthenticated', 'Token signature does not verify')
  }
  const claims = json(encodedClaims)
  if (claims.iss !== policy.issuer) throw new Refused('unauthenticated', 'Token has another issuer')
  const audience = typeof claims.aud === 'string' ? [claims.aud] : claims.aud
  if (!Array.isArray(audience) || !audience.includes(policy.audience)) {
    throw new Refused('unauthenticated', 'Token is meant for another audience')
  }
  const now = keys.now() / 1000
  if (time(claims, 'exp') <= now - policy.leewaySeconds) throw new Refused('unauthenticated', 'Token expired')
  if (time(claims, 'nbf') > now + policy.leewaySeconds)
    throw new Refused('unauthenticated', 'Token not yet valid')
  if (time(claims, 'iat') > now + policy.leewaySeconds)
    throw new Refused('unauthenticated', 'Token issued later')
  claim(claims, 'repository', policy.repository)
  claim(claims, 'ref', policy.ref)
  claim(claims, 'event_name', policy.events)
  return claims
}
