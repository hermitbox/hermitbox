// SPDX-License-Identifier: Apache-2.0
/** Which page addresses the browser Worker may load: public http and https only. It refuses
 * loopback, private, link-local, shared, multicast and reserved IP literals and local-only host
 * names before the engine is asked. On Cloudflare a Worker's fetch reaches no private network
 * anyway; this check makes `wrangler dev` and any other runtime refuse them too, and says why.
 * It cannot see what a public name resolves to, so a name that resolves to a private address is
 * left to the runtime's own network. Not for the page's subresources, which Kitesurf already
 * refuses on private addresses. */

/** Each refused IPv4 range as [first octets, prefix length], from IANA's special-purpose
 * address registry (RFC 6890 and its updates). */
const IPV4_REFUSED: readonly (readonly [readonly number[], number])[] = [
  [[0], 8],
  [[10], 8],
  [[100, 64], 10],
  [[127], 8],
  [[169, 254], 16],
  [[172, 16], 12],
  [[192, 0, 0], 24],
  [[192, 0, 2], 24],
  [[192, 168], 16],
  [[198, 18], 15],
  [[198, 51, 100], 24],
  [[203, 0, 113], 24],
  [[224], 4],
  [[240], 4],
]
/** Host names that only ever mean this machine or its own network (RFC 6761, RFC 6762, and the
 * `internal` name ICANN reserved for private use). */
const LOCAL_SUFFIXES = ['localhost', 'local', 'internal', 'home.arpa']

export type Verdict = { url: URL } | { refused: string }

function ipv4(host: string): number[] | undefined {
  const parts = host.split('.')
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part)))
    return undefined
  const octets = parts.map(Number)
  return octets.every((octet) => octet <= 255) ? octets : undefined
}
function inRange(
  octets: number[],
  [first, prefix]: readonly [readonly number[], number],
) {
  const address = octets.reduce((sum, octet) => sum * 256 + octet, 0)
  const base = [...first, 0, 0, 0, 0]
    .slice(0, 4)
    .reduce((sum, octet) => sum * 256 + octet, 0)
  const size = 2 ** (32 - prefix)
  return Math.floor(address / size) === Math.floor(base / size)
}
/** The eight 16-bit groups of an IPv6 literal as the URL parser writes it (no brackets, `::`
 * for the longest zero run, no embedded dotted IPv4). */
function groups(host: string): number[] | undefined {
  const [head = '', tail] = host.toLowerCase().split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  if (tail === undefined && left.length !== 8) return undefined
  const zeros = Array(8 - left.length - right.length).fill('0')
  const all = [...left, ...(tail === undefined ? [] : zeros), ...right]
  if (all.length !== 8 || !all.every((part) => /^[0-9a-f]{1,4}$/.test(part)))
    return undefined
  return all.map((part) => Number.parseInt(part, 16))
}
/** An IPv6 literal (without its brackets) that is not a public address. Only global unicast
 * (2000::/3) passes, which leaves out loopback, unspecified, IPv4-mapped and -compatible,
 * NAT64, unique-local, link-local and multicast addresses. Inside it, documentation
 * (2001:db8::/32) and Teredo (2001::/32) are refused, and 6to4 (2002::/16) is refused when the
 * IPv4 address it carries is. */
function privateIpv6(host: string) {
  const parts = groups(host)
  if (!parts) return true
  const [first = 0, second = 0, third = 0] = parts
  if ((first & 0xe000) !== 0x2000) return true
  if (first === 0x2001 && (second === 0x0db8 || second === 0)) return true
  if (first === 0x2002) {
    const carried = [second >> 8, second & 0xff, third >> 8, third & 0xff]
    return IPV4_REFUSED.some((range) => inRange(carried, range))
  }
  return false
}

/** Parses a page address and refuses what isn't a public http or https one, saying why. */
export function pageAddress(input: unknown): Verdict {
  if (typeof input !== 'string') return { refused: 'url must be a string' }
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return { refused: 'url is not a valid URL' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return { refused: 'url must use http or https' }
  if (url.username || url.password)
    return { refused: 'url must not carry credentials' }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (host.includes(':')) {
    if (privateIpv6(host)) return { refused: `${host} is not a public address` }
    return { url }
  }
  const octets = ipv4(host)
  if (octets) {
    if (IPV4_REFUSED.some((range) => inRange(octets, range)))
      return { refused: `${host} is not a public address` }
    return { url }
  }
  const name = host.toLowerCase()
  if (
    !name.includes('.') ||
    LOCAL_SUFFIXES.some(
      (suffix) => name === suffix || name.endsWith(`.${suffix}`),
    )
  )
    return { refused: `${host} names a local host, not a public one` }
  return { url }
}
