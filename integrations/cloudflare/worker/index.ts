// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Cloudflare Worker entrypoint routing public Hermitbox API calls (`/v1/*`,
 * `/healthz`) to `HermitboxControl`, verified scoped sandbox agent calls
 * (`/_sandboxes/:id/_hermitbox/*`) to `HermitboxContainer`, and exposed container
 * ports (`/_ports/:id/:port/*` and `<id>-<port>.<edgeDomain>`). Re-exports
 * `@cloudflare/containers` `ContainerProxy` and `@cloudflare/sandbox` gateways.
 *
 * This module does not hold durable state itself.
 */

import { ContainerProxy } from '@cloudflare/containers'
import { DirectoryBackupGateway, S3Gateway } from '@cloudflare/sandbox'
import { StatusCodes } from 'http-status-codes'
import { verifySandboxToken } from '../src/tokens.ts'
import { HermitboxControl } from './control.ts'
import { type CloudflareWorkerEnv, tokenSecretFor } from './env.ts'
import { HermitboxContainer } from './sandbox.ts'

export {
  ContainerProxy,
  DirectoryBackupGateway,
  HermitboxContainer,
  HermitboxControl,
  S3Gateway,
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

function matchPortHostname(
  hostname: string,
  edgeDomain?: string,
): { sandboxId: string; port: number } | null {
  if (!edgeDomain) return null
  const suffix = `.${edgeDomain.toLowerCase()}`
  const lower = hostname.toLowerCase()
  if (!lower.endsWith(suffix)) return null
  const label = lower.slice(0, -suffix.length)
  const sep = label.lastIndexOf('-')
  if (sep <= 0) return null
  const port = Number(label.slice(sep + 1))
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { sandboxId: label.slice(0, sep), port }
}

type WorkerEnv = CloudflareWorkerEnv<HermitboxControl, HermitboxContainer>

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url)

    const hostRoute = matchPortHostname(url.hostname, env.HERMITBOX_EDGE_DOMAIN)
    if (hostRoute) {
      const stub = env.HERMITBOX_CONTAINER.get(
        env.HERMITBOX_CONTAINER.idFromName(hostRoute.sandboxId),
      )
      return stub.forwardPort(hostRoute.port, request)
    }

    if (url.pathname === '/healthz' || url.pathname.startsWith('/v1/')) {
      const control = env.HERMITBOX_CONTROL.get(
        env.HERMITBOX_CONTROL.idFromName('control'),
      )
      return control.fetch(request)
    }

    const agentMatch = /^\/_sandboxes\/([^/]+)(\/_hermitbox(?:\/.*)?)$/.exec(
      url.pathname,
    )
    if (agentMatch) {
      const sandboxId = decodeURIComponent(agentMatch[1] ?? '')
      const agentPath = agentMatch[2] ?? '/_hermitbox'
      const tok = readAgentToken(request, url)
      const claims = tok
        ? await verifySandboxToken(tokenSecretFor(env), tok, sandboxId)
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
      const stub = env.HERMITBOX_CONTAINER.get(
        env.HERMITBOX_CONTAINER.idFromName(sandboxId),
      )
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
      const stub = env.HERMITBOX_CONTAINER.get(
        env.HERMITBOX_CONTAINER.idFromName(sandboxId),
      )
      return stub.forwardPort(port, new Request(rewritten.toString(), request))
    }

    return Response.json(
      { error: { code: 'not_found', message: 'No such endpoint' } },
      { status: StatusCodes.NOT_FOUND },
    )
  },
} satisfies ExportedHandler<WorkerEnv>
