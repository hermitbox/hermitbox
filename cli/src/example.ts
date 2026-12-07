// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** `hermitbox example`: list the examples, or write one into a directory as a project to open and
 * run, then print the commands its README gives to run it. The examples are this release's, packed
 * into the CLI when it was built (`example-pack.ts`), so it needs no daemon and no network. Not for
 * packing them, or for templates, which `template.ts` makes on a host. */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'
import { packExamples } from './example-pack.ts' with { type: 'macro' }
import type { Example } from './example-pack.ts'

export const EXAMPLES: Example[] = packExamples()

const usage = 'Usage: hermitbox example [<name> [<dir>]]'

/** One line per example: its name and what you get. */
export function exampleList(examples = EXAMPLES) {
  const width = Math.max(...examples.map(({ name }) => name.length))
  return [
    `Examples from Hermitbox ${HERMITBOX_VERSION}; hermitbox example <name> writes one:`,
    '',
    ...examples.map(
      ({ name, summary }) => `  ${name.padEnd(width)}  ${summary}`,
    ),
  ].join('\n')
}

/** A path as a shell reads it, quoted only when it has to be. */
const shellWord = (word: string) =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`

/** Write `example` into `dir`, which must be new or empty, and return what to tell the person. */
export function writeExample(example: Example, dir: string) {
  const target = resolve(dir)
  if (existsSync(target)) {
    if (!statSync(target).isDirectory())
      throw new Error(`${dir} is a file; give a new or empty directory`)
    if (readdirSync(target).length > 0)
      throw new Error(
        `${dir} is not empty; give a new or empty directory, such as hermitbox example ${example.name} <dir>`,
      )
  }
  for (const file of example.files) {
    const path = join(target, file.path)
    mkdirSync(dirname(path), { recursive: true })
    const contents =
      file.base64 === undefined
        ? (file.text ?? '')
        : Buffer.from(file.base64, 'base64')
    // `wx`: a file that appeared meanwhile is never overwritten.
    writeFileSync(path, contents, { flag: 'wx' })
    if (file.executable) chmodSync(path, 0o755)
  }
  return [
    `Wrote the ${example.name} example from Hermitbox ${HERMITBOX_VERSION} to ${dir} (${example.files.length} files).`,
    '',
    'Run it:',
    `  cd ${shellWord(dir)}`,
    ...example.next.map((line) => `  ${line}`),
    '',
    `${join(dir, 'README.md')} says more.`,
  ].join('\n')
}

export function example(args: string[], examples = EXAMPLES) {
  const [name, dir, ...rest] = args
  if (rest.length > 0 || name?.startsWith('-') || dir?.startsWith('-'))
    throw new Error(usage)
  if (name === undefined) {
    console.log(exampleList(examples))
    return
  }
  const found = examples.find((each) => each.name === name)
  if (!found)
    throw new Error(
      `Unknown example: ${name}. Run 'hermitbox examples' to list them.`,
    )
  console.log(writeExample(found, dir ?? name))
}
