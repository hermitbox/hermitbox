// SPDX-License-Identifier: AGPL-3.0-only
/** Run a README's actual code fences, so documentation examples are the code exercised in CI. */
import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
// The first example runs on an ordinary user's host; the last, a container, on a server preset.
const print =
  args[0] === '--print-first' || args[0] === '--print-last'
    ? args.shift()
    : undefined
const [file, language, ...command] = args
if (!file || !language || (print ? command.length !== 0 : !command.length))
  throw new Error(
    'Use FILE LANGUAGE COMMAND..., --print-first FILE LANGUAGE or --print-last FILE LANGUAGE',
  )
const blocks = [
  ...readFileSync(file, 'utf8').matchAll(/^```([^\n]*)\n([\s\S]*?)^```/gm),
].filter((match) => match[1] === language)
const example = print === '--print-last' ? blocks.at(-1) : blocks[0]
if (!example) throw new Error('No runnable README examples')
if (print) {
  process.stdout.write(example[2] as string)
} else {
  for (const block of blocks) {
    const process = Bun.spawn(command, {
      stdin: new TextEncoder().encode(block[2] as string),
      stdout: 'inherit',
      stderr: 'inherit',
      cwd: file.startsWith('sdk/typescript/') ? 'sdk/typescript' : undefined,
    })
    if ((await process.exited) !== 0) throw new Error(`${file} example failed`)
  }
}
