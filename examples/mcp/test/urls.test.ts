/** Tests of personal MCP URLs' paths: only a 64-hex secret before /mcp counts. */
import { expect, test } from 'bun:test'
import { personalSecret } from '../src/path.ts'

const secret = 'a'.repeat(64)

test('a personal path gives its secret', () => {
  expect(personalSecret(`/u/${secret}/mcp`)).toBe(secret)
})

test('anything else is not a personal URL', () => {
  for (const path of [
    '/mcp',
    `/u/${secret}`,
    `/u/${secret}/mcp/x`,
    `/u/${'a'.repeat(63)}/mcp`,
    `/u/${'A'.repeat(64)}/mcp`,
    `/u/${secret}x/mcp`,
  ])
    expect(personalSecret(path)).toBeNull()
})
