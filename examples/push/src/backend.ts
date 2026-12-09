// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Chooses how the push Worker reaches Hermitbox: an external Hermitbox API host
 * (`HERMITBOX_API_URL`, such as the Linux server preset) or this Worker's own
 * bundled `HermitboxControl` and `HermitboxContainer` Durable Objects via internal
 * service dispatch over `https://hermitbox.internal`.
 *
 * It is not for exposing Hermitbox's `/v1/*` API to the public internet; only
 * in-Worker callers use `sandboxFetch`.
 */

import { Hermitbox } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { verifySandboxToken } from '../../../integrations/cloudflare/src/tokens.ts'

export const INTERNAL_HOST = 'hermitbox.internal'
export const INTERNAL_ORIGIN = `https://${INTERNAL_HOST}`
const PLACEHOLDER_API_KEY = 'local-cloudflare'

export interface LocalControlStub {
  fetch(request: Request): Promise<Response>
}

export interface LocalContainerStub {
  fetch(request: Request): Promise<Response>
  forwardPort(port: number, request: Request): Promise<Response>
}

export interface LocalControlNamespace {
  idFromName(name: string): unknown
  get(id: unknown): LocalControlStub
}

export interface LocalContainerNamespace {
  idFromName(name: string): unknown
  get(id: unknown): LocalContainerStub
}

export interface BackendEnv {
  HERMITBOX_API_URL?: string
  HERMITBOX_API_KEY?: string
  HERMITBOX_TOKEN_SECRET?: string
  TURNSTILE_SECRET?: string
  HERMITBOX_CONTROL?: LocalControlNamespace
  HERMITBOX_CONTAINER?: LocalContainerNamespace
}

export function hasLocalCloudflare(env: BackendEnv): boolean {
  return (
    !env.HERMITBOX_API_URL &&
    Boolean(env.HERMITBOX_CONTROL && env.HERMITBOX_CONTAINER)
  )
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(input),
  )
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}

/**
 * Derives separate internal `apiKey` and `tokenSecret` values when running on
 * Cloudflare Containers without explicit `HERMITBOX_API_KEY` or
 * `HERMITBOX_TOKEN_SECRET`, so `TURNSTILE_SECRET` never travels raw in headers
 * or serves directly as the token-signing HMAC key.
 */
export async function deriveInternalCredentials(
  env: BackendEnv,
): Promise<{ apiKey: string; tokenSecret: string }> {
  if (env.HERMITBOX_API_KEY) {
    return {
      apiKey: env.HERMITBOX_API_KEY,
      tokenSecret: env.HERMITBOX_TOKEN_SECRET ?? env.HERMITBOX_API_KEY,
    }
  }
  if (!env.TURNSTILE_SECRET) {
    throw new Error(
      'Set HERMITBOX_API_KEY (or TURNSTILE_SECRET on the Cloudflare Containers preset) before running Hermitbox',
    )
  }
  const [apiKey, tokenSecret] = await Promise.all([
    sha256Hex(`hermitbox-push:api:${env.TURNSTILE_SECRET}`),
    env.HERMITBOX_TOKEN_SECRET
      ? Promise.resolve(env.HERMITBOX_TOKEN_SECRET)
      : sha256Hex(`hermitbox-push:token:${env.TURNSTILE_SECRET}`),
  ])
  return { apiKey, tokenSecret }
}

function readAgentToken(request: Request, url: URL): string {
  const auth = request.headers.get('authorization') ?? ''
  if (auth.startsWith('Bearer ')) return auth.slice('Bearer '.length)
  const queryToken = url.searchParams.get('token')
  if (queryToken) return queryToken
  const protocols = request.headers.get('sec-websocket-protocol') ?? ''
  for (const part of protocols.split(',')) {
    const trimmed = part.trim()
    if (trimmed.startsWith('hermitbox-token.')) {
      return trimmed.slice('hermitbox-token.'.length)
    }
  }
  return ''
}

export function sandboxFetch(env: BackendEnv): typeof fetch {
  if (!hasLocalCloudflare(env)) {
    return ((input, init) => fetch(input, init)) as typeof fetch
  }
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request =
      input instanceof Request
        ? init
          ? new Request(input, init)
          : input
        : new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== INTERNAL_ORIGIN) {
      return fetch(request)
    }

    const controlNs = env.HERMITBOX_CONTROL
    const containerNs = env.HERMITBOX_CONTAINER
    if (!controlNs || !containerNs) {
      throw new Error(
        'HERMITBOX_CONTROL and HERMITBOX_CONTAINER bindings are missing',
      )
    }

    if (url.pathname === '/healthz' || url.pathname.startsWith('/v1/')) {
      const { apiKey } = await deriveInternalCredentials(env)
      const headers = new Headers(request.headers)
      const auth = headers.get('authorization')
      if (!auth || auth === `Bearer ${PLACEHOLDER_API_KEY}`) {
        headers.set('authorization', `Bearer ${apiKey}`)
      }
      const forwarded = new Request(request.url, {
        method: request.method,
        headers,
        body: request.body,
      })
      const stub = controlNs.get(controlNs.idFromName('control'))
      return stub.fetch(forwarded)
    }

    const agentMatch = /^\/_sandboxes\/([^/]+)(\/_hermitbox(?:\/.*)?)$/.exec(
      url.pathname,
    )
    if (agentMatch) {
      const sandboxId = decodeURIComponent(agentMatch[1] ?? '')
      const agentPath = agentMatch[2] ?? '/_hermitbox'
      const { tokenSecret } = await deriveInternalCredentials(env)
      const tok = readAgentToken(request, url)
      const claims = tok
        ? await verifySandboxToken(tokenSecret, tok, sandboxId)
        : null
      if (!claims) {
        return Response.json(
          {
            error: {
              code: 'unauthorized',
              message: 'A valid scoped sandbox token is required',
            },
          },
          { status: StatusCodes.UNAUTHORIZED },
        )
      }
      const rewritten = new URL(request.url)
      rewritten.pathname = agentPath
      const headers = new Headers(request.headers)
      headers.set('x-hermitbox-epoch', String(claims.epoch))
      const stub = containerNs.get(containerNs.idFromName(sandboxId))
      return stub.fetch(
        new Request(rewritten.toString(), {
          method: request.method,
          headers,
          body: request.body,
        }),
      )
    }

    const portMatch = /^\/_ports\/([^/]+)\/(\d+)(\/.*)?$/.exec(url.pathname)
    if (portMatch) {
      const sandboxId = decodeURIComponent(portMatch[1] ?? '')
      const port = Number(portMatch[2])
      const rewritten = new URL(request.url)
      rewritten.pathname = portMatch[3] || '/'
      const stub = containerNs.get(containerNs.idFromName(sandboxId))
      return stub.forwardPort(port, new Request(rewritten.toString(), request))
    }

    return Response.json(
      { error: { code: 'not_found', message: 'No such endpoint' } },
      { status: StatusCodes.NOT_FOUND },
    )
  }) as typeof fetch
}

export function createClient(env: BackendEnv): Hermitbox {
  if (hasLocalCloudflare(env)) {
    return new Hermitbox({
      url: INTERNAL_ORIGIN,
      key: PLACEHOLDER_API_KEY,
      fetch: sandboxFetch(env),
    })
  }
  if (!env.HERMITBOX_API_URL || !env.HERMITBOX_API_KEY) {
    throw new Error(
      'HERMITBOX_API_URL and HERMITBOX_API_KEY are required when local Cloudflare Container bindings are absent',
    )
  }
  return new Hermitbox({
    url: env.HERMITBOX_API_URL,
    key: env.HERMITBOX_API_KEY,
    // The global fetch, called as a plain function (the SDK's own default
    // would call it bound to the client).
    fetch: ((input, init) => fetch(input, init)) as typeof fetch,
  })
}
