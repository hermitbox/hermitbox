// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Who may write to the cache Worker: a GitHub Actions OIDC token, verified with jose against
 * GitHub's published keys, from a trusted run of main, or a short-lived session JWT this Worker
 * signed after verifying that OIDC token (so a Rust build longer than GitHub's 5-minute OIDC
 * lifetime keeps writing through sccache without storing any static credential in Actions).
 *
 * Not for reading (anyone may read; digests or build keys decide what a reader keeps) or for
 * routing and R2 storage (`index.ts`).
 */
import {
  createRemoteJWKSet,
  customFetch,
  errors,
  type JWTPayload,
  jwtVerify,
  SignJWT,
} from 'jose'
import { HOUR_S, MINUTE_MS, MINUTE_S } from '../../../control/src/durations.ts'

/** What a token must say, and where its issuer publishes the keys that sign it. */
export interface Policy {
  issuer: string
  jwks: string
  audience: string
  repository: string | readonly string[]
  ref: string
  events: readonly string[]
  /** How far a runner's clock may be from this one, in seconds. */
  leewaySeconds: number
}

const GITHUB_ACTIONS = 'https://token.actions.githubusercontent.com'
const SESSION_ISSUER = 'https://cache.hbx.sh'
const SESSION_AUDIENCE = 'https://cache.hbx.sh/session'
/** A write session outlives the longest CI job, then expires on its own. */
export const SESSION_TTL_S = 2 * HOUR_S

export const POLICY: Policy = {
  issuer: GITHUB_ACTIONS,
  // GitHub's OIDC discovery document names this key set (GITHUB_ACTIONS/.well-known/openid-configuration).
  jwks: `${GITHUB_ACTIONS}/.well-known/jwks`,
  audience: 'https://cache.hbx.sh',
  repository: 'hermitbox/hermitbox',
  ref: 'refs/heads/main',
  events: ['push', 'workflow_dispatch'],
  leewaySeconds: MINUTE_S,
}

/** Trusted main runs of either Rust repository that may populate the shared sccache bucket. */
export const CACHE_POLICY: Policy = {
  ...POLICY,
  repository: ['hermitbox/hermitbox', 'hermitbox/desktop'],
  events: ['push', 'workflow_dispatch', 'schedule', 'workflow_run'],
}

/** Trusted main runs of hermitbox/hermitbox that may publish content-addressed build outputs. */
export const BUILDS_POLICY: Policy = {
  ...POLICY,
  events: ['push', 'workflow_dispatch', 'schedule', 'workflow_run'],
}

/** Keys are fetched again after this long, or sooner for a key id not yet seen. */
const KEYS_KEPT_MS = 10 * MINUTE_MS
/** An unknown key id refetches the set at most this often, so forged ids can't flood GitHub. */
const REFETCH_AFTER_MS = MINUTE_MS
/** A token older than this is refused whatever its expiry says; GitHub's live minutes. */
const OLDEST_TOKEN_S = HOUR_S

/** Why a token was refused: `unauthenticated` when it proves nothing, `forbidden` when it proves another run. */
export class Refused extends Error {
  constructor(
    readonly reason: 'unauthenticated' | 'forbidden',
    message: string,
  ) {
    super(message)
  }
}

/** The issuer's signing keys, kept for a while and fetched again for an unknown key id. */
export class Keys {
  readonly set: ReturnType<typeof createRemoteJWKSet>

  constructor(
    readonly url: string,
    fetcher: (url: string) => Promise<Response> = (url) => fetch(url),
  ) {
    this.set = createRemoteJWKSet(new URL(url), {
      cacheMaxAge: KEYS_KEPT_MS,
      cooldownDuration: REFETCH_AFTER_MS,
      [customFetch]: (target: string) => fetcher(target),
    })
  }
}

/** jose's answers for a token that proves nothing; anything else (GitHub unreachable) is thrown on. */
const UNPROVEN = [
  errors.JWTInvalid,
  errors.JWSInvalid,
  errors.JWTExpired,
  errors.JWTClaimValidationFailed,
  errors.JWSSignatureVerificationFailed,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
]

function claim(
  claims: JWTPayload,
  name: string,
  expected: string | readonly string[],
) {
  const value = claims[name]
  const allowed = typeof expected === 'string' ? [expected] : expected
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Refused(
      'forbidden',
      `Token's ${name} is not ${allowed.join(' or ')}`,
    )
  }
}

/** The claims of token, once its signature, issuer, audience, times and run all check out. */
export async function verify(
  token: string,
  keys: Keys,
  policy: Policy = POLICY,
): Promise<JWTPayload> {
  let claims: JWTPayload
  try {
    ;({ payload: claims } = await jwtVerify(token, keys.set, {
      algorithms: ['RS256'],
      issuer: policy.issuer,
      audience: policy.audience,
      clockTolerance: policy.leewaySeconds,
      maxTokenAge: OLDEST_TOKEN_S,
      requiredClaims: ['exp', 'nbf', 'iat'],
    }))
  } catch (error) {
    if (UNPROVEN.some((kind) => error instanceof kind)) {
      throw new Refused('unauthenticated', (error as Error).message)
    }
    throw error
  }
  claim(claims, 'repository', policy.repository)
  claim(claims, 'ref', policy.ref)
  claim(claims, 'event_name', policy.events)
  return claims
}

/** Mint a short-lived HS256 write token scoped to one repository after OIDC verification. */
export async function signSession(
  repository: string,
  secret: string,
): Promise<{ token: string; expiresAt: string }> {
  const nowSeconds = Math.floor(Date.now() / 1000)
  const exp = nowSeconds + SESSION_TTL_S
  const token = await new SignJWT({ repository })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(SESSION_ISSUER)
    .setAudience(SESSION_AUDIENCE)
    .setSubject(repository)
    .setIssuedAt(nowSeconds)
    .setNotBefore(nowSeconds)
    .setExpirationTime(exp)
    .sign(new TextEncoder().encode(secret))
  return { token, expiresAt: new Date(exp * 1000).toISOString() }
}

/** Verify a session token minted by this Worker and check its repository claim. */
export async function verifySession(
  token: string,
  secret: string,
  allowedRepository: string | readonly string[],
): Promise<JWTPayload> {
  let claims: JWTPayload
  try {
    ;({ payload: claims } = await jwtVerify(
      token,
      new TextEncoder().encode(secret),
      {
        algorithms: ['HS256'],
        issuer: SESSION_ISSUER,
        audience: SESSION_AUDIENCE,
        clockTolerance: MINUTE_S,
        maxTokenAge: SESSION_TTL_S + MINUTE_S,
        requiredClaims: ['exp', 'nbf', 'iat', 'sub'],
      },
    ))
  } catch (error) {
    if (UNPROVEN.some((kind) => error instanceof kind)) {
      throw new Refused('unauthenticated', (error as Error).message)
    }
    throw error
  }
  claim(claims, 'sub', allowedRepository)
  return claims
}

/** Inspect a JWT header's algorithm without trusting it, to pick session vs GitHub OIDC checks. */
export function jwtAlgorithm(token: string): string | null {
  const first = token.split('.')[0]
  if (!first) return null
  try {
    const padded = first.replace(/-/g, '+').replace(/_/g, '/')
    const decoded = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, '='))
    const header = JSON.parse(decoded) as { alg?: unknown }
    return typeof header.alg === 'string' ? header.alg : null
  } catch {
    return null
  }
}
