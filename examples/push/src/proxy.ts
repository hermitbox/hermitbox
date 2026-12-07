// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Sends a visitor's request on to a sandbox's address at the Hermitbox
 * host's edge, and waits while the sandbox wakes or starts, so the visitor
 * sees the page and never the gap. It serves the shared preview and each
 * visitor's own copy alike.
 *
 * It is not for choosing which sandbox a request goes to (`worker.ts`,
 * `copies.ts`).
 */
import { HermitboxError } from 'hermitbox'
import { StatusCodes } from 'http-status-codes'
import { MINUTE_MS, SECOND_MS } from '../../../control/src/durations.ts'
import { client, type RemoteEnv } from './remote.ts'

/** Hop-by-hop and Cloudflare's own headers stay here; the rest go on. */
const DROPPED = [
  'host',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'x-forwarded-proto',
  'x-real-ip',
]

/**
 * Cloudflare's own answers for an origin that reset the connection, refused
 * it or never answered: 520 to 524 in Cloudflare's "Cloudflare 5xx errors"
 * (developers.cloudflare.com/support/troubleshooting/http-status-codes/).
 * A Worker's fetch passes them on when the host's edge resets a request to a
 * preview that is still waking.
 */
const CLOUDFLARE_ORIGIN_ERRORS = [520, 521, 522, 523, 524]

/** The answers a waking preview gives until its app listens again. */
const WAKING = new Set<number>([
  StatusCodes.BAD_GATEWAY,
  StatusCodes.SERVICE_UNAVAILABLE,
  StatusCodes.GATEWAY_TIMEOUT,
  ...CLOUDFLARE_ORIGIN_ERRORS,
])
/** How long a request waits for a waking preview, and how often it asks. */
const WAKE_MS = MINUTE_MS
const WAKE_POLL_MS = SECOND_MS / 2

/**
 * Whether Hermitbox says a sandbox no longer exists. At the edge a deleted
 * sandbox and a waking one answer alike (503), so a request asks once
 * before it waits.
 */
export async function gone(env: RemoteEnv, sandbox: string) {
  try {
    await client(env).sandbox(sandbox, { wake: false })
    return false
  } catch (error) {
    return (
      error instanceof HermitboxError && error.status === StatusCodes.NOT_FOUND
    )
  }
}

/** The request sent on to `origin`, or `undefined` when the sandbox turned
 * out to be deleted while the request waited for it. */
export async function forward(
  request: Request,
  env: RemoteEnv,
  ctx: ExecutionContext,
  origin: string,
  sandbox: string,
) {
  const url = new URL(request.url)
  const upstream = new URL(url.pathname + url.search, origin)
  const headers = new Headers(request.headers)
  for (const name of DROPPED) headers.delete(name)
  const send = () =>
    fetch(upstream, {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
    })
  let answer = await send()
  // A preview that was asleep wakes on this request, and its app takes a
  // few seconds to listen again: a request that can be sent twice waits for
  // it here.
  const repeatable =
    (request.method === 'GET' || request.method === 'HEAD') &&
    !request.headers.get('upgrade')
  // Whether the sandbox is gone is asked beside the first wait, so a wake
  // isn't held up by the question.
  let deleted = false
  if (repeatable && WAKING.has(answer.status))
    ctx.waitUntil(
      gone(env, sandbox).then((isGone) => {
        deleted = isGone
      }),
    )
  const until = Date.now() + WAKE_MS
  while (repeatable && WAKING.has(answer.status) && Date.now() < until) {
    await answer.body?.cancel()
    await scheduler.wait(WAKE_POLL_MS)
    if (deleted) return undefined
    answer = await send()
  }
  return answer
}
