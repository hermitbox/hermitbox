// SPDX-License-Identifier: AGPL-3.0-only
/** HTTP relay responses retain representation headers and discard per-connection metadata.
 * A response served on a shared-origin path alias (`/sandboxes/<id>/...`) also loses
 * Service-Worker-Allowed; one from a workload's own origin keeps it. */
export function responseHeaders(
  input: Headers,
  { sharedOrigin = false }: { sharedOrigin?: boolean } = {},
) {
  const headers = new Headers(input)
  // RFC 9110 section 7.6.1 requires removing Connection and every field it nominates.
  for (const name of (headers.get('connection') ?? '').split(','))
    if (name.trim()) headers.delete(name.trim())
  for (const name of [
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
  ])
    headers.delete(name)
  // Path-aliased sandboxes share the loopback HTTP origin with control's welcome page; without
  // Service-Worker-Allowed a worker stays within its own /sandboxes/<id>/ports/<port>/ path.
  if (sharedOrigin) headers.delete('service-worker-allowed')
  return headers
}
