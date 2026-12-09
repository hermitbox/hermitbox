/** The address a visitor types, read the way an address bar reads it. */
import { limits } from './limits.ts'

/** An address as typed, as the browser opens it: `example.com` is `https://example.com/`.
 * Only http and https; one with a user name or password is refused, so none reaches a log. */
export function address(typed: unknown): URL | null {
  if (typeof typed !== 'string') return null
  const text = typed.trim()
  if (!text || text.length > limits.urlChars) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
    ? text
    : `https://${text}`
  if (!URL.canParse(withScheme)) return null
  const url = new URL(withScheme)
  if (url.username || url.password) return null
  return url.protocol === 'https:' || url.protocol === 'http:' ? url : null
}
