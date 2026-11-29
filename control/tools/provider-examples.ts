// SPDX-License-Identifier: AGPL-3.0-only
/** Execute every connect-guide code fence and the complete provider example against CI's live install. */
import { readFileSync } from 'node:fs'

export async function runProviderExamples(options: {
  url: string
  key: string
}) {
  const env = {
    ...process.env,
    HERMITBOX_API_URL: options.url,
    HERMITBOX_API_KEY: options.key,
  }
  const run = async (args: string[], input?: string) => {
    const child = Bun.spawn([process.execPath, ...args], {
      env,
      stdin: input === undefined ? 'ignore' : new TextEncoder().encode(input),
      stdout: 'inherit',
      stderr: 'inherit',
    })
    if (await child.exited)
      throw new Error(`Provider example failed: ${args.join(' ')}`)
  }
  await run(['examples/rivet-provider.ts'])
  for (const file of [
    'docs/integrations/rivet.md',
    'docs/integrations/rivet-harness.md',
  ]) {
    const blocks = [
      ...readFileSync(file, 'utf8').matchAll(/^```([^\n]*)\n([\s\S]*?)^```/gm),
    ]
    const expected = file === 'docs/integrations/rivet-harness.md' ? 1 : 2
    if (blocks.length !== expected)
      throw new Error(
        `Expected ${expected} runnable connection examples in ${file}`,
      )
    for (const block of blocks) {
      if (block[1] !== 'ts')
        throw new Error(`Unexecuted ${block[1]} block in ${file}`)
      await run(['-'], block[2])
    }
  }
}
