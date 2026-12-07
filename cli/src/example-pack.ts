// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Packs the repository's `examples/` into the CLI, so `hermitbox example` writes the examples of
 * its own release with no download. `example.ts` calls `packExamples` as a Bun macro: it runs when
 * the CLI is bundled (or transpiled, under `bun run` and `bun test`), and its result is inlined.
 *
 * An example stands alone once written. A file it reaches elsewhere in the repository (a relative
 * path that leaves its directory) is packed under `hermitbox/` at its repository path, and the
 * reference is rewritten to point there; a README's link to the repository becomes a link to this
 * release's source on GitHub; a `workspace:*` dependency on the SDK becomes this version.
 *
 * Not for writing files or for the command's words: `example.ts` does both. */
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import { HERMITBOX_VERSION } from '../../control/src/generated/release.ts'

/** One file of an example: UTF-8 text, or bytes in base64 when they aren't text. */
export type ExampleFile = {
  path: string
  text?: string
  base64?: string
  executable?: boolean
}
export type Example = {
  name: string
  /** The README's first paragraph: what you get, in one line. */
  summary: string
  /** The first `sh` block under the README's "Run it" heading. */
  next: string[]
  files: ExampleFile[]
}

/** Where an example's files from elsewhere in the repository go, at their repository paths. */
export const VENDOR_DIR = 'hermitbox'
const SOURCE = 'https://github.com/hermitbox/hermitbox'
const REPOSITORY = new URL('../../', import.meta.url).pathname
/** The checkout being packed: this one, or another a test lays out. */
let root = REPOSITORY
/** Ignored wherever they are, as the repository's own `.gitignore` files and tools leave them. */
const ALWAYS_IGNORED = ['node_modules', '.wrangler', '.dev.vars', '.git']
/** A relative path written in a file: one or more `../` and what follows. */
const RELATIVE = /(?<![\w./-])((?:\.\.\/)+[\w@.-]*(?:\/[\w@.-]+)*\/?)/g
/** A path relative to its own file's directory, `./` and what follows: in a packed file it names
 * a neighbour the packed file needs too. */
const SIBLING = /(?<![\w./-])(\.\/[\w@.-]+(?:\/[\w@.-]+)*)/g
/** Files whose relative paths are code to follow, not prose. */
const CODE = /\.(ts|tsx|js|mjs|cjs|json|jsonc|toml|sh)$/

type Rule = { base: string; glob: Bun.Glob; anchored: boolean; dir: boolean }

function rules(dir: string): Rule[] {
  let text: string
  try {
    text = readFileSync(join(root, dir, '.gitignore'), 'utf8')
  } catch {
    return []
  }
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      if (line.startsWith('!'))
        throw new Error(`${dir}/.gitignore: negation is not supported`)
      const dirOnly = line.endsWith('/')
      const pattern = line.replace(/^\/|\/$/g, '')
      return {
        base: dir,
        glob: new Bun.Glob(pattern),
        anchored: pattern.includes('/') || line.startsWith('/'),
        dir: dirOnly,
      }
    })
}

function ignored(path: string, isDir: boolean, active: Rule[]) {
  const name = posix.basename(path)
  if (ALWAYS_IGNORED.includes(name)) return true
  return active.some(
    (rule) =>
      (!rule.dir || isDir) &&
      rule.glob.match(rule.anchored ? posix.relative(rule.base, path) : name),
  )
}

/** The repository paths of the files under `dir`, as git would list them. */
export function filesUnder(dir: string): string[] {
  const parents = dir
    .split('/')
    .map((_, at, parts) => parts.slice(0, at).join('/'))
  const walk = (at: string, active: Rule[]): string[] => {
    const here = [...active, ...rules(at)]
    return readdirSync(join(root, at), { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .flatMap((entry) => {
        const path = `${at}/${entry.name}`
        if (ignored(path, entry.isDirectory(), here)) return []
        return entry.isDirectory() ? walk(path, here) : [path]
      })
  }
  return walk(dir, parents.flatMap(rules))
}

const exists = (path: string) => {
  try {
    return statSync(join(root, path))
  } catch {
    return undefined
  }
}

/** The repository path a relative reference in `file` names, when it leaves `inside`. */
function outside(file: string, reference: string, inside: string) {
  const target = posix
    .normalize(posix.join(posix.dirname(file), reference))
    .replace(/\/$/, '')
  const leaves =
    target !== inside &&
    !target.startsWith(`${inside}/`) &&
    !target.startsWith('..')
  // `.` is the repository's root: a script that finds its clone, which no example can take along.
  return leaves && target !== '.' ? target : undefined
}

const under = (paths: string[], path: string) =>
  paths.some((at) => path === at || path.startsWith(`${at}/`))

/** Refuses a path any part of which is a symbolic link: a link could carry a file from outside the
 * checkout into the CLI, so the pack fails and names it rather than reading through it. */
function refuseLinks(path: string) {
  const parts = path.split('/')
  for (let at = 1; at <= parts.length; at++) {
    const part = parts.slice(0, at).join('/')
    if (lstatSync(join(root, part)).isSymbolicLink())
      throw new Error(
        `${part} is a symbolic link; the example pack reads no links`,
      )
  }
}

const asRelative = (path: string) =>
  path.startsWith('../') ? path : `./${path}`

function text(bytes: Uint8Array) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

/** What a README says an example is and how to run it. */
export function readmeFacts(readme: string) {
  const lines = readme.split('\n')
  const title = lines.findIndex((line) => line.startsWith('# '))
  const paragraph: string[] = []
  for (const line of lines.slice(title + 1)) {
    if (line.trim()) paragraph.push(line.trim())
    else if (paragraph.length) break
  }
  const summary = paragraph
    .join(' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`/g, '')
    .replace(/\.$/, '')
  const heading = lines.findIndex((line) => /^## Run it\b/.test(line))
  const open = lines.findIndex(
    (line, at) => at > heading && line.trim() === '```sh',
  )
  const close = lines.findIndex(
    (line, at) => at > open && line.trim() === '```',
  )
  const next =
    heading < 0 || open < 0 || close < 0
      ? []
      : lines.slice(open + 1, close).map((line) => line.trimEnd())
  return { summary, next }
}

function pack(name: string): Example {
  const home = `examples/${name}`
  refuseLinks(home)
  const out = new Map<string, ExampleFile>()
  const own = filesUnder(home)
  const vendored: string[] = []
  const vendor = (path: string) => {
    if (!under(vendored, path)) vendored.push(path)
  }
  const references = (file: string) => {
    if (!CODE.test(file)) return []
    refuseLinks(file)
    return [...readFileSync(join(root, file), 'latin1').matchAll(RELATIVE)].map(
      (match) => match[1] as string,
    )
  }
  // What the example's code names elsewhere is packed: first what exists, so that a path under it
  // that a script makes later (a `generated/` directory) is rewritten too.
  for (const file of own)
    for (const reference of references(file)) {
      const target = outside(file, reference, home)
      if (target && exists(target)) vendor(target)
    }
  /** A reference that leaves the example: a link for prose, a packed path for code. */
  const follow = (file: string, path: string, reference: string) => {
    const target = outside(file, reference, home)
    if (!target) return reference
    // A link is written from its words alone, so a build that holds no docs/ writes the same one.
    if (file.startsWith(`${home}/`) && file.endsWith('.md')) {
      const tree = reference.endsWith('/') || !/\.\w+$/.test(target)
      return `${SOURCE}/${tree ? 'tree' : 'blob'}/v${HERMITBOX_VERSION}/${target}`
    }
    if (!(exists(target) || under(vendored, target))) return reference
    if (!CODE.test(file)) return reference
    vendor(target)
    // A packed file keeps its repository path, so its own references stay as they are.
    if (!file.startsWith(`${home}/`)) return reference
    const to = posix.relative(posix.dirname(path), `${VENDOR_DIR}/${target}`)
    return asRelative(to) + (reference.endsWith('/') ? '/' : '')
  }
  const add = (file: string, path: string) => {
    refuseLinks(file)
    const bytes = readFileSync(join(root, file))
    const contents = text(bytes)
    if (contents === undefined) {
      out.set(path, { path, base64: Buffer.from(bytes).toString('base64') })
      return
    }
    let written = contents.replace(RELATIVE, (reference: string) =>
      follow(file, path, reference),
    )
    // A packed file's own neighbours come with it; the example's own stay where they are.
    if (!file.startsWith(`${home}/`))
      written = written.replace(SIBLING, (reference: string) =>
        follow(file, path, reference),
      )
    if (posix.basename(path) === 'package.json') {
      written = written.replace(
        /"hermitbox": "workspace:\*"/g,
        `"hermitbox": "${HERMITBOX_VERSION}"`,
      )
      if (written.includes('workspace:'))
        throw new Error(`${file}: a workspace dependency other than the SDK`)
    }
    const executable = (statSync(join(root, file)).mode & 0o111) !== 0
    out.set(path, {
      path,
      text: written,
      ...(executable ? { executable } : {}),
    })
  }
  for (const file of own) add(file, posix.relative(home, file))
  // Packing a file can name more; each is packed once.
  for (let at = 0; at < vendored.length; at++) {
    const path = vendored[at] as string
    const files = exists(path)?.isDirectory() ? filesUnder(path) : [path]
    for (const file of files) add(file, `${VENDOR_DIR}/${file}`)
  }
  const readme = out.get('README.md')?.text
  if (readme === undefined) throw new Error(`${home} has no README.md`)
  return {
    name,
    ...readmeFacts(readme),
    files: [...out.values()].sort((a, b) => (a.path < b.path ? -1 : 1)),
  }
}

/** Every example, by name. A macro: its value is computed when the CLI is built. */
export function packExamples(repository = REPOSITORY): Example[] {
  root = repository
  try {
    refuseLinks('examples')
    return readdirSync(join(root, 'examples'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => pack(entry.name))
      .sort((a, b) => (a.name < b.name ? -1 : 1))
  } finally {
    root = REPOSITORY
  }
}

/** The directory a packed file came from, for the test that holds the pack to git. */
export const repoPathOf = (example: string, path: string) =>
  path.startsWith(`${VENDOR_DIR}/`)
    ? path.slice(VENDOR_DIR.length + 1)
    : `examples/${example}/${path}`
