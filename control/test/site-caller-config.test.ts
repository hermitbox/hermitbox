// SPDX-License-Identifier: AGPL-3.0-only
/** Mutate real guide blocks to catch configurations the reference transport would otherwise
 * accept through ambient credentials or ignored vendor fields. No agent account is involved. */
import { expect, test } from 'bun:test'
import { ZodError } from 'zod'
import { callerBlocks, mcpPages } from '../../site/tools/sources.ts'
import { siteActionStep, siteMcpConfiguration } from '../tools/site-callers.ts'

const guides = callerBlocks()
const environment = {
  HERMITBOX_API_URL: 'https://api.example.test',
  HERMITBOX_API_KEY: 'site-config-fixture',
}
function guide(id: string) {
  const page = guides.find((page) => page.id === id)
  const block = page?.codes[0]
  if (!page || !block) throw new Error('Canonical guide missing')
  return { id: page.id, ...block }
}

test('every canonical MCP guide supplies its own complete credential environment', () => {
  const mcp = guides.filter((page) => mcpPages.includes(page.id))
  expect(mcp.map((page) => page.id).sort()).toEqual([...mcpPages].sort())
  for (const page of mcp) {
    const block = guide(page.id)
    expect(
      siteMcpConfiguration(block.id, block.language, block.code, environment),
    ).toEqual({
      command: 'hermitbox',
      args: ['mcp'],
      env: environment,
    })
  }
})

test('Codex cannot pass through missing or duplicate environment grants', () => {
  const block = guide('integrations/codex')
  const missing = block.code.replace(/^env_vars.*$/m, '')
  expect(() =>
    siteMcpConfiguration(block.id, block.language, missing, environment),
  ).toThrow(ZodError)
  const duplicate = block.code.replace(
    '"HERMITBOX_API_KEY"',
    '"HERMITBOX_API_URL"',
  )
  expect(() =>
    siteMcpConfiguration(block.id, block.language, duplicate, environment),
  ).toThrow(ZodError)
})

test('Cursor needs its documented transport and variable syntax', () => {
  const block = guide('integrations/cursor')
  const config = JSON.parse(block.code)
  delete config.mcpServers.hermitbox.type
  expect(() =>
    siteMcpConfiguration(
      block.id,
      block.language,
      JSON.stringify(config),
      environment,
    ),
  ).toThrow(ZodError)
  expect(() =>
    siteMcpConfiguration(
      block.id,
      block.language,
      block.code.replaceAll('${env:', '${'),
      environment,
    ),
  ).toThrow(ZodError)
})

test('missing MCP environment mappings and disabled servers cannot be ignored', () => {
  const block = guide('integrations/claude')
  const config = JSON.parse(block.code)
  delete config.mcpServers.hermitbox.env.HERMITBOX_API_KEY
  expect(() =>
    siteMcpConfiguration(
      block.id,
      block.language,
      JSON.stringify(config),
      environment,
    ),
  ).toThrow(ZodError)
  config.mcpServers.hermitbox.env.HERMITBOX_API_KEY =
    '$' + '{HERMITBOX_API_KEY}'
  config.mcpServers.hermitbox.disabled = true
  expect(() =>
    siteMcpConfiguration(
      block.id,
      block.language,
      JSON.stringify(config),
      environment,
    ),
  ).toThrow(ZodError)
  expect(() =>
    siteMcpConfiguration(block.id, block.language, block.code, {}),
  ).toThrow(ZodError)
})

test('Copilot tool filtering and additional servers must be executed or refused', () => {
  const block = guide('integrations/vscode')
  const config = JSON.parse(block.code)
  config.mcpServers.hermitbox.tools = []
  expect(() =>
    siteMcpConfiguration(
      block.id,
      block.language,
      JSON.stringify(config),
      environment,
    ),
  ).toThrow(ZodError)
  config.mcpServers.hermitbox.tools = ['*']
  config.mcpServers.other = { command: 'false' }
  expect(() =>
    siteMcpConfiguration(
      block.id,
      block.language,
      JSON.stringify(config),
      environment,
    ),
  ).toThrow(ZodError)
})

test('Action blocks cannot hide unexecuted steps, conditions or inputs', () => {
  const block = guide('integrations/github-actions')
  expect(siteActionStep(block.code).with.run).toBe('echo hello')
  expect(() => siteActionStep(`${block.code}\n- run: exit 1\n`)).toThrow(
    ZodError,
  )
  expect(() =>
    siteActionStep(block.code.replace('  with:', '  if: false\n  with:')),
  ).toThrow(ZodError)
  expect(() => siteActionStep(`${block.code}\n    snapshot: 'true'\n`)).toThrow(
    ZodError,
  )
})

test('quickstart pages extract every runnable block without env-var or tier branching', () => {
  const expected = {
    'get-started/quickstart': ['sh', 'ts', 'python', 'rust', 'ts'],
    'get-started/typescript': ['ts', 'ts'],
    'get-started/python': ['python', 'python'],
    'get-started/rust': ['rust', 'rust'],
    'get-started/cli': ['sh', 'sh'],
  }
  for (const [id, languages] of Object.entries(expected)) {
    const page = guides.find((entry) => entry.id === id)
    expect(page?.codes.map((block) => block.language)).toEqual(languages)
    for (const block of page?.codes ?? []) {
      expect(block.code).not.toContain('HERMITBOX_API_URL')
      expect(block.code).not.toContain('HERMITBOX_API_KEY')
      expect(block.code).not.toContain('HERMITBOX_IMAGE')
      expect(block.code).not.toContain('hb.project()')
    }
  }
})
