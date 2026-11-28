// SPDX-License-Identifier: Apache-2.0
import { startTransition } from 'react'
import { hydrateRoot } from 'react-dom/client'
import { HydratedRouter } from 'react-router/dom'

// Both preview addresses serve this mount. On the dedicated host a visitor can also enter
// at its root, so put the browser at the route the server rendered before hydrating it.
const mount = import.meta.env.BASE_URL.replace(/\/$/, '')
const url = new URL(window.location.href)
if (mount && url.pathname !== mount && !url.pathname.startsWith(`${mount}/`)) {
  url.pathname = mount + url.pathname
  window.history.replaceState(window.history.state, '', url)
}
startTransition(() => hydrateRoot(document, <HydratedRouter />))
