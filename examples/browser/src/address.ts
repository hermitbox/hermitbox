/** The address a visitor types, read the way an address bar reads it. */
import { limits } from './limits.ts'

/** An address as typed, as one the engine takes: `example.com` is `https://example.com/`. */
export function address(typed: unknown): URL | null {
  if (typeof typed !== 'string') return null
  const text = typed.trim()
  if (!text || text.length > limits.urlChars) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
    ? text
    : `https://${text}`
  if (!URL.canParse(withScheme)) return null
  const url = new URL(withScheme)
  return url.protocol === 'https:' || url.protocol === 'http:' ? url : null
}
