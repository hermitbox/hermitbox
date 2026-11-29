// SPDX-License-Identifier: AGPL-3.0-only
/** Webhook registration prints the signing secret once; listings and dead letters omit it. */
import { option, publicTransport } from './sandbox.ts'

/** The verbs `webhook` answers, and the event kinds an endpoint gets when `--kinds` is left out. */
export const WEBHOOK_VERBS = ['create', 'ls', 'rm', 'deadletters'] as const
export const WEBHOOK_FLAGS = ['--kinds'] as const
export const DEFAULT_KINDS = ['created', 'deleted'] as const
const usage = () =>
  new Error(
    'Usage: hermitbox webhook create <url> [--kinds <kinds>] | ls | rm <webhook-id> | deadletters <webhook-id>',
  )
export async function webhook(args: string[]) {
  const [verb, id] = args
  const http = publicTransport()
  if (verb === 'create') {
    if (!id) throw usage()
    return http.request('/v1/webhooks', 'POST', {
      url: id,
      kinds: option(args, '--kinds')?.split(',') ?? [...DEFAULT_KINDS],
    })
  }
  if (verb === 'ls') return http.request('/v1/webhooks')
  if (verb === 'rm' && id)
    return http.request(`/v1/webhooks/${encodeURIComponent(id)}`, 'DELETE')
  if (verb === 'deadletters' && id)
    return http.request(`/v1/webhooks/${encodeURIComponent(id)}/deadletters`)
  throw usage()
}
