// SPDX-License-Identifier: AGPL-3.0-only
/** The built-in CPU model server has a verified local model and an editable chat preview. */
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'
import { defaultAllowedImages } from '../src/up-images.ts'

test('the CPU model server is admitted by the server preset and checks its model before first use', () => {
  const plan = builtinTemplate('llama-cpp')
  expect(plan?.name).toBe('llama-cpp')
  if (!plan?.files || !plan.from) throw new Error('Missing model project')
  expect(defaultAllowedImages(false)).toContain(plan.from)
  expect(plan.files['model.sha256']).toMatch(/^[0-9a-f]{64} {2}model\.gguf\n$/)
  expect(plan.files['AGENTS.md']).toContain('public/index.html')
  expect(plan.env?.LD_LIBRARY_PATH).toBe('/app')
  expect(plan.start).toContain('--gpu-layers 0')
  expect(plan.preview?.port).toBe(8080)
})
