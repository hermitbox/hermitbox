// SPDX-License-Identifier: Apache-2.0
/** What a request asks for, read from its JSON body: a public page address and whether to take
 * a screenshot. Anything else is refused with the reason. Not for the secret (worker.ts) or for
 * which addresses are public (address.ts). */
import { pageAddress } from './address.ts'

export type Asked =
  | { url: URL; screenshot: boolean }
  | { refused: string; invalid: boolean }

/** Reads a parsed JSON body. `invalid` marks a malformed request, as against a refused address. */
export function asked(body: unknown): Asked {
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return {
      refused: 'The body must be a JSON object: {"url", "screenshot"?}',
      invalid: true,
    }
  const { url, screenshot } = body as { url?: unknown; screenshot?: unknown }
  if (screenshot !== undefined && typeof screenshot !== 'boolean')
    return { refused: 'screenshot must be true or false', invalid: true }
  const verdict = pageAddress(url)
  if ('refused' in verdict) return { refused: verdict.refused, invalid: false }
  return { url: verdict.url, screenshot: screenshot === true }
}
