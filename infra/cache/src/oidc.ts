// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Who may write to the input mirror: a GitHub Actions OIDC token, verified with jose against
 * GitHub's published keys, from a run of main of hermitbox/hermitbox started by a push or a
 * dispatch. No credential is stored anywhere: GitHub signs each run's token and its keys decide.
 *
 * Not for reading (anyone may read; the digest decides what a reader keeps) or for the bytes'
 * own check (`index.ts`).
 */
import {
  createRemoteJWKSet,
  customFetch,
  errors,
  type JWTPayload,
  jwtVerify,
} from 'jose'
import { HOUR_S, MINUTE_MS, MINUTE_S } from '../../../control/src/durations.ts'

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
  audience: 'https://cache.hbx.sh',
  repository: 'hermitbox/hermitbox',
  ref: 'refs/heads/main',
  events: ['push', 'workflow_dispatch'],
  leewaySeconds: MINUTE_S,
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
