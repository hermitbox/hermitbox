<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Edge

<p>
  <a href="../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

The Hermitbox edge is the public entry point for sandboxes. It forwards TLS, HTTP and raw TCP
connections to the sandbox that owns them and holds a connection while control wakes it.

Run it with the edge token shared with control:

```sh
bun edge/src/agent.ts
```

TLS SNI, HTTP/1.1 Host and raw TCP port fronts forward original bytes without TLS termination or
application messages. The sandbox owns its TLS certificate.

HTTP and TLS fronts bind only after the first route list is applied. Raw ports and extra TLS
listeners are added individually; updates retain other routes.

## Network access

The private network must allow the edge to reach control's API listener and the node's allocated
ports, and allow only edge addresses in `hermitboxd`'s `network.edge_ips`. Control alone reaches
its management API and control-audience ports.

Keep ops/metrics private. A node needs no public address. Do not expose Docker, Postgres or S3
administration to the internet.

| Environment                                   | Default                                                 |
| --------------------------------------------- | ------------------------------------------------------- |
| HERMITBOX_CONTROL_URL                         | http://127.0.0.1:8082                                   |
| HERMITBOX_EDGE_TOKEN                          | required; same token in control, at least 32 characters |
| HERMITBOX_EDGE_ID                             | OS hostname; unique per edge                            |
| HERMITBOX_EDGE_HOST                           | 0.0.0.0 (public fronts)                                 |
| HERMITBOX_EDGE_HTTP_PORT                      | 80                                                      |
| HERMITBOX_EDGE_TLS_PORT                       | 443                                                     |
| HERMITBOX_EDGE_METRICS_HOST                   | 127.0.0.1                                               |
| HERMITBOX_EDGE_METRICS_PORT                   | 9090                                                    |
| HERMITBOX_EDGE_HOLD_SECONDS                   | 5, from the measurements in docs/reference/edge.md      |
| HERMITBOX_EDGE_GREETING_SECONDS               | 5                                                       |
| HERMITBOX_EDGE_BUFFER_BYTES                   | 65536, across greeting and hold                         |
| HERMITBOX_EDGE_REQUEST_SECONDS                | 3, each control request                                 |
| HERMITBOX_EDGE_ADDRESS_CONNECTIONS_PER_SECOND | 5                                                       |
| HERMITBOX_EDGE_ADDRESS_CONNECTIONS_BURST      | 30                                                      |
| HERMITBOX_EDGE_ADDRESS_GREETING               | 10                                                      |
| HERMITBOX_EDGE_ADDRESS_OPEN_CONNECTIONS       | 64                                                      |
| HERMITBOX_EDGE_SERVER_CONNECTIONS_PER_SECOND  | 20                                                      |
| HERMITBOX_EDGE_SERVER_CONNECTIONS_BURST       | 100                                                     |
| HERMITBOX_EDGE_SERVER_OPEN_CONNECTIONS        | 300                                                     |

## Routing and ports

Control's `HERMITBOX_EDGE_PORT_RANGE` defaults to `20000-20100`. A public port's `front` is http, tls or
port; default http (tls when `tls: true`). `tls: true` uses the spec's port as the extra public
TLS port, which must lie inside `HERMITBOX_EDGE_PORT_RANGE`; otherwise TLS uses 443. Use aliases to
give multiple HTTP/TLS ports distinct hostnames. A hostname belongs to one sandbox on every front,
and an alias can't take the form of a sandbox id.

Raw port allocations survive moves and wait ten minutes after deletion before reuse. Public UDP
is refused; private UDP remains supported by the node. No PROXY header is added.

## Wake and sessions

Connections waiting for one sandbox share a wake request. Leaving one connection does not cancel
another's wake. No bytes are sent to a waiting client; ingress buffering and the monotonic hold
are bounded.

After splice, the hold timer no longer governs the connection. A higher epoch
closes older connections, even if a port/address is reused, and delayed older routes are ignored.
Route deletion closes its connections.

Session refreshes every 30 seconds keep control's idle
policy aware of long-lived connections; stale sessions expire after two minutes.

## Metrics and testing

The private /metrics listener reports routes/version held, a route-freshness lag indicator,
current holds, wake answers/outcomes, refusals by limit, report failures and stale closes. Labels
never contain an address or sandbox id.

Failed polling keeps held routes; failed wakes close the waiting connection within its hold. For a
one-host deployment leave control on loopback and point `HERMITBOX_CONTROL_URL` at it.

Run `bun run check` for unit tests and `bun run e2e` for daemon-backed end-to-end tests.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../.github/assets/divider-dark.png">
    <img alt="" src="../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../LICENSE.md).
