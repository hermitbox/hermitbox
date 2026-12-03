// SPDX-License-Identifier: AGPL-3.0-only
/** Stack builds prepare an immutable project once and fork its snapshot for each caller. */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { builtinTemplate } from '../src/builtin-template.ts'

test('Next.js has a pinned project template with a dev server', () => {
  const plan = builtinTemplate('nextjs')
  expect(plan).toBeDefined()
  expect(plan?.from).toMatch(/@sha256:[a-f0-9]{64}$/)
  expect(plan?.isolation).toBe('container')
  expect(plan?.start).toBeTruthy()
})

// The release stage copies source paths into /src. Its full build also runs on both architectures.
test('the release image stages each embedded Next.js project file before compiling the CLI', () => {
  const dockerfile = readFileSync(
    new URL('../../Dockerfile', import.meta.url),
    'utf8',
  )
  const stage = dockerfile
    .split(/^FROM .* AS javascript$/m)[1]
    ?.split(/^RUN bun run release:build/m)[0]
  if (!stage) throw new Error('Missing release JavaScript build stage')
  const copies = [...stage.matchAll(/^COPY (\S+) (\S+)$/gm)]
  const files = builtinTemplate('nextjs')?.files
  if (!files) throw new Error('Missing Next.js project files')
  const missing = Object.keys(files).filter((file) => {
    const expected = posix.join('templates/stacks/nextjs', file)
    return !copies.some(([, source, target]) => {
      const suffix = posix.relative(target, expected)
      return !suffix.startsWith('..') && posix.join(source, suffix) === expected
    })
  })
  expect(missing).toEqual([])
})
