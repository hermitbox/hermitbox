// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * How an edge asks for its routes (`edge.ts`), in what the edge's own image carries, which
 * imports nothing.
 *
 * Every route list has a version, sent with it in `ROUTES_VERSION_HEADER`: milliseconds, larger for
 * a later list. An edge names itself in `EDGE_ID_HEADER` and says in `ROUTES_HELD_HEADER` the
 * version it holds every route of, applied. A sandbox reads as running only once every edge that
 * counts holds the version that first named it running, so an edge says a version only once it
 * holds all of that list, and asks again at once after applying a new one. The list's ETag, sent
 * back as `If-None-Match`, only spares sending a list the edge has already.
 */
export const EDGE_ID_HEADER = 'x-edge-id'
export const EDGE_FEATURES_HEADER = 'x-hermitbox-edge-features'
export const SSH_TCP_FEATURE = 'ssh-tcp'
export const SSH_WEBSOCKET_FEATURE = 'ssh-websocket'
export const HTTP_ONLY_FEATURE = 'http-only'
export const AGENT_ROUTE_PORT = '_hermitbox'
export const ROUTES_VERSION_HEADER = 'x-routes-version'
export const ROUTES_HELD_HEADER = 'x-routes-held'
/**
 * Milliseconds the control plane may hold an ask whose list the edge already has, answering at
 * once when the list changes. The control plane says back the wait it kept, and an edge that sees
 * it asks again at once; one that doesn't keeps asking once a second.
 */
export const ROUTES_WAIT_HEADER = 'x-routes-wait'
/** When the edge's agent started, in milliseconds: a restarted edge is given time to catch up. */
export const EDGE_STARTED_HEADER = 'x-edge-started'

// IANA service-name registry: default cleartext HTTP and TLS HTTP ports.
export const HTTP_FRONT_PORT = 80
export const TLS_FRONT_PORT = 443
