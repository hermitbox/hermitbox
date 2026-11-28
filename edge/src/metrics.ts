// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Bounded-label Prometheus counters; routing never reads metrics to make decisions. */
export class Metrics {
  readonly counters = new Map<string, number>()
  routes = 0
  version = 0
  holds = 0
  count(name: string, label?: string, count = 1) {
    const key = `hermitbox_edge_${name}${label ? `{reason="${label.replaceAll(/[^a-zA-Z0-9_-]/g, '_')}"}` : ''}`
    this.counters.set(key, (this.counters.get(key) ?? 0) + count)
  }
  render() {
    return (
      [
        `hermitbox_edge_routes_held ${this.routes}`,
        `hermitbox_edge_version_held ${this.version}`,
        `hermitbox_edge_holds ${this.holds}`,
        ...[...this.counters].map(([key, value]) => `${key} ${value}`),
      ].join('\n') + '\n'
    )
  }
}
