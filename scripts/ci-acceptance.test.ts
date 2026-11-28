// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test } from 'bun:test'

type Step = { uses?: string; with?: Record<string, string> }
type Job = { needs?: string; steps: Step[] }

test('the shared acceptance build survives a consumer rerun requested on day 30', async () => {
  const file = Bun.file(new URL('../.github/workflows/ci-acceptance.yml', import.meta.url))
  const { jobs } = Bun.YAML.parse(await file.text()) as { jobs: Record<string, Job> }
  const artifact = 'ci-release-build'
  const upload = jobs.build.steps.find(step => step.with?.name === artifact)
  // Actions can queue a consumer on the last rerun day before it reaches the download.
  expect(Number(upload?.with?.['retention-days'])).toBeGreaterThan(30)
  for (const name of ['e2e', 'one-box']) {
    const consumer = jobs[name]
    expect(consumer.needs).toBe('build')
    const downloadsBuild = consumer.steps.some(step =>
      step.uses?.startsWith('actions/download-artifact@') && step.with?.name === artifact
    )
    expect(downloadsBuild, name).toBe(true)
  }
})
