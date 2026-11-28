// SPDX-License-Identifier: AGPL-3.0-only
/** Offline knowledge projects import and run the chosen orchestration or retrieval framework. */
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

for (const [name, pkg] of [
  ['langgraph', 'langgraph'],
  ['llamaindex', 'llama-index-core'],
]) {
  test(`${name} warms a local document search with an editable corpus`, () => {
    const plan = builtinTemplate(name)
    expect(plan?.name).toBe(name)
    if (!plan?.files) throw new Error('Missing knowledge project')
    expect(plan.files['requirements.txt']).toContain(`${pkg}==`)
    expect(JSON.parse(plan.files['documents.json']).length).toBeGreaterThan(1)
    expect(plan.files['AGENTS.md']).toContain('documents.json')
    expect(plan.preview?.port).toBe(8000)
  })
}
