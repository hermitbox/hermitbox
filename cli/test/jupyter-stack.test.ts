// SPDX-License-Identifier: AGPL-3.0-only
/** Jupyter starts an authenticated notebook with the interpreter's data libraries. */
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'
import { defaultAllowedImages } from '../src/up-images.ts'

test('the Jupyter project ships an executable data notebook and checks its contents', () => {
  const plan = builtinTemplate('jupyter')
  expect(plan?.name).toBe('jupyter')
  if (!plan?.from || !plan.files) throw new Error('Missing Jupyter project')
  expect(defaultAllowedImages(false)).toContain(plan.from)
  expect(plan.preview?.port).toBe(8000)
  const notebook = JSON.parse(plan.files['project/analysis.ipynb'])
  expect(notebook.nbformat).toBe(4)
  expect(
    notebook.cells.some(
      (cell: { cell_type: string }) => cell.cell_type === 'code',
    ),
  ).toBe(true)
  for (const name of [
    'jupyterlab',
    'numpy',
    'pandas',
    'matplotlib',
    'scipy',
    'scikit-learn',
  ])
    expect(plan.files['requirements.txt']).toContain(`${name}==`)
  expect(plan.files['AGENTS.md']).toContain('analysis.ipynb')
})
