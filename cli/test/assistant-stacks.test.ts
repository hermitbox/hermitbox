// SPDX-License-Identifier: AGPL-3.0-only
/** Each SDK runs a local chat pipeline against a model kept inside the template. */
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'
import { defaultAllowedImages } from '../src/up-images.ts'

for (const [name, library] of [
  ['ai-sdk-chat', 'ai'],
  ['mastra', '@mastra/core'],
  ['openai-agents', '@openai/agents'],
]) {
  test(`${name} installs its SDK and starts a private local model`, () => {
    const project = builtinTemplate(name)
    expect(project?.name).toBe(name)
    if (!project?.files || !project.from)
      throw new Error('Missing assistant project')
    expect(defaultAllowedImages(false)).toContain(project.from)
    const manifest = JSON.parse(project.files['package.json'])
    expect(manifest.dependencies[library]).toMatch(/^\d+\.\d+\.\d+$/)
    expect(project.files['respond.mjs']).toContain(library)
    expect(project.files['model.sha256']).toMatch(
      /^[0-9a-f]{64} {2}model\.gguf/,
    )
    expect(project.start).toContain('serve.mjs')
    expect(project.preview?.port).toBe(8000)
  })
}

test('CrewAI runs its flow against the same local CPU model', () => {
  const project = builtinTemplate('crewai')
  expect(project?.name).toBe('crewai')
  if (!project?.files) throw new Error('Missing CrewAI project')
  expect(project.files['requirements.txt']).toContain(
    'crewai==1.15.45 --hash=sha256:',
  )
  expect(project.files['flow.py']).toContain('from crewai')
  expect(project.files['AGENTS.md']).toContain('flow.py')
  expect(project.preview?.port).toBe(8000)
  // Its wheels exceed the memory-backed /tmp, so pip stages them on the data disk.
  expect(project.run?.find((step) => step.includes('pip install'))).toContain(
    'TMPDIR="$tmp"',
  )
})
