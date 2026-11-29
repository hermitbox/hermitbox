// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Grafana imports and Prometheus alerts must point to the samples hermitbox publishes. */
import { expect, test } from 'bun:test'

const root = new URL('../../deploy/observability/', import.meta.url)

type Dashboard = {
  uid: string
  templating: { list: { type: string; name: string }[] }
  panels: {
    id: number
    title: string
    datasource: { uid: string }
    targets: { expr: string }[]
  }[]
}
type Rules = {
  groups: {
    rules: {
      alert: string
      expr: string
      for: string
      annotations: { summary: string }
    }[]
  }[]
}

for (const [name, signals] of Object.entries({
  host: [
    'hermitboxd_workloads',
    'hermitboxd_issues',
    'hermitboxd_workload_memory_working_set_bytes',
    'hermitboxd_operation_duration_seconds_bucket',
  ],
  fleet: [
    'hermitbox_control_http_requests_total',
    'hermitbox_control_scheduler_refusals_total',
    'hermitbox_control_archive_upload_queue',
    'hermitbox_control_store_leases',
    'hermitbox_control_fleet_metrics_available',
  ],
})) {
  test(`the ${name} dashboard can select its datasource and query published signals`, async () => {
    const dashboard: Dashboard = await Bun.file(
      new URL(`${name}.json`, root),
    ).json()
    expect(dashboard.uid).toBe(`hermitbox-${name}`)
    const source = dashboard.templating.list.find(
      (v) => v.type === 'datasource',
    )
    const target = dashboard.templating.list.find((v) => v.type === 'query')
    expect(source?.name).toBe('prometheus')
    expect(target?.name).toBe('instance')
    const expressions = dashboard.panels.flatMap((panel) => {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Grafana's own datasource variable, kept literal
      expect(panel.datasource.uid).toBe('${prometheus}')
      expect(panel.title.length).toBeGreaterThan(0)
      return panel.targets.map((query) => query.expr)
    })
    expect(new Set(dashboard.panels.map((p) => p.id)).size).toBe(
      dashboard.panels.length,
    )
    for (const expression of expressions)
      expect(expression).toContain('instance="$instance"')
    for (const signal of signals)
      expect(expressions.some((e) => e.includes(signal))).toBe(true)
  })
}

test('host and fleet alerts cover reported failures and retain sustained-incident hold times', async () => {
  const { groups } = Bun.YAML.parse(
    await Bun.file(new URL('alerts.yml', root)).text(),
  ) as Rules
  const rules = groups.flatMap((g) => g.rules)
  const expected = {
    HermitboxNodeReconciliationIssues: 'hermitboxd_issues > 0',
    HermitboxFleetMetricsUnavailable:
      'hermitbox_control_fleet_metrics_available == 0',
    HermitboxArchiveUploadFailures:
      'hermitbox_control_archive_upload_queue{state="failed"} > 0',
    HermitboxEdgeRoutesBehind: 'hermitbox_edge_version_lag > 0',
  }
  for (const [name, expression] of Object.entries(expected)) {
    const rule = rules.find((r) => r.alert === name)
    expect(rule?.expr).toBe(expression)
    expect(rule?.for).toMatch(/^[1-9]\d*m$/)
    expect(rule?.annotations.summary.length).toBeGreaterThan(0)
  }
})
