// SPDX-License-Identifier: AGPL-3.0-only
/** Validate the optional documentation address without inventing a public hostname. */
import { HERMITBOX_VERSION } from './generated/release.ts'

const invalidAddress =
  'HERMITBOX_SITE_URL must be an HTTP(S) address without credentials, query or fragment'
export function siteAddress(value?: string) {
  if (!value) return { origin: undefined, prefix: '/', configured: undefined }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(invalidAddress)
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(invalidAddress)
  const prefix = `${url.pathname.replace(/\/$/, '')}/`
  return { origin: url.origin, prefix, configured: `${url.origin}${prefix}` }
}

/** The documentation's caller pages, by route (site/tools/sources.ts's callerPages). */
const callers = [
  ['get-started/typescript', 'TypeScript'],
  ['get-started/python', 'Python'],
  ['get-started/rust', 'Rust'],
  ['get-started/cli', 'CLI'],
  ['integrations/github-actions', 'GitHub Actions'],
  ['integrations/mcp', 'Agents over MCP'],
  ['guides/webhooks', 'Webhooks'],
  ['get-started/http', 'Plain HTTP'],
] as const
export function welcomeConnectGuides(value?: string) {
  const { configured } = siteAddress(value)
  return configured
    ? callers.map(([id, title]) => ({
        id,
        title,
        url: `${configured}v${HERMITBOX_VERSION}/${id}/`,
      }))
    : []
}
