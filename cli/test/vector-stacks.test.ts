// SPDX-License-Identifier: AGPL-3.0-only
/** Each vector project serves a native database alongside an editable sample search. */
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

for (const name of ['qdrant', 'typesense']) {
  test(`${name} warms its database and exposes a local vector search`, () => {
    const plan = builtinTemplate(name)
    expect(plan?.name).toBe(name)
    if (!plan?.files || !plan.preview) throw new Error('Missing vector project')
    expect(plan.preview.port).toBe(8000)
    expect(plan.files['AGENTS.md']).toContain('vectors.json')
    expect(plan.start).toContain('serve.py')
    expect(JSON.parse(plan.files['vectors.json'])).toHaveLength(3)
  })
}
