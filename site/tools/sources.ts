// SPDX-License-Identifier: AGPL-3.0-only
/** Canonical documentation inventory, content parity and caller fences. This module never
 * generates a second Markdown tree or reads through a source symlink. */
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import matter from 'gray-matter'
import { fromMarkdown } from 'mdast-util-from-markdown'

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
export const site = join(root, 'site')
export const digest = (body: string) =>
  createHash('sha256').update(body).digest('hex')
export function routeId(file: string) {
  if (file === 'docs/README.md') return 'reference'
  if (file.startsWith('sdk/')) return file.replace('/README.md', '')
  return file
    .replace(/^docs\//, '')
    .replace(/\.md$/, '')
    .replace(/\/README$/, '/index')
}
export function sourceFiles(directory = root) {
  const files: string[] = []
  const visit = (file: string) => {
    const full = join(directory, file)
    const stat = lstatSync(full)
    if (stat.isSymbolicLink())
      throw new Error(`Documentation source is a symlink: ${file}`)
    if (stat.isDirectory()) {
      for (const name of readdirSync(full).sort()) visit(`${file}/${name}`)
    } else if (file.endsWith('.md')) files.push(file)
  }
  visit('docs')
  for (const file of ['sdk', 'sdk/typescript', 'sdk/python', 'sdk/rust']) {
    if (lstatSync(join(directory, file)).isSymbolicLink())
      throw new Error(`Documentation source is a symlink: ${file}`)
  }
  visit('sdk/typescript/README.md')
  visit('sdk/python/README.md')
  visit('sdk/rust/README.md')
  return files.sort()
}
export function source(file: string, directory = root) {
  const parsed = matter(readFileSync(join(directory, file), 'utf8'))
  const heading = /^#{1,6}\s+(.+)$/m.exec(parsed.content)?.[1]
  const title =
    parsed.data.title ??
    heading ??
    file.split('/').at(-1)?.replace(/\.md$/, '').replaceAll('-', ' ')
  if (typeof title !== 'string' || !title.trim())
    throw new Error(`Missing page title: ${file}`)
  return {
    file,
    id: routeId(file),
    body: parsed.content,
    title,
    data: parsed.data,
  }
}
export function verifySources(
  entries: Array<{ id: string; filePath?: string; body?: string }>,
  directory = root,
  collectionRoot = site,
) {
  const expected = new Map(
    sourceFiles(directory).map((file) => [file, source(file, directory)]),
  )
  const seen = new Set<string>()
  const routes = new Set<string>()
  checkAgentPrompts([...expected.values()])
  const pages = entries.map((entry) => {
    if (!entry.filePath)
      throw new Error(`Page has no canonical file: ${entry.id}`)
    const file = relative(
      directory,
      resolve(collectionRoot, entry.filePath),
    ).replaceAll('\\', '/')
    const canonical = expected.get(file)
    if (!canonical || seen.has(file))
      throw new Error(`Unexpected or repeated page: ${file}`)
    if (entry.body !== canonical.body)
      throw new Error(`Page differs from canonical source: ${file}`)
    if (entry.id !== canonical.id || routes.has(entry.id))
      throw new Error(`Page route drift: ${file}`)
    seen.add(file)
    routes.add(entry.id)
    return { file, id: entry.id, digest: digest(canonical.body) }
  })
  for (const file of expected.keys())
    if (!seen.has(file)) throw new Error(`Page missing from site: ${file}`)
  return pages.sort((a, b) => a.file.localeCompare(b.file))
}
/** The folders whose pages ask the reader to do something. */
const taskFolders = [
  'docs/get-started/',
  'docs/guides/',
  'docs/integrations/',
  'docs/hosting/',
]
/** The languages of a block the reader runs: a shell, TypeScript or JavaScript, Python or Rust. */
const runnable = new Set([
  'sh',
  'bash',
  'shell',
  'ts',
  'typescript',
  'js',
  'javascript',
  'python',
  'py',
  'rust',
  'rs',
])
/** A page has steps when it has an ordered list or a block the reader runs. */
export function hasSteps(body: string) {
  type Node = {
    type: string
    ordered?: boolean | null
    lang?: string | null
    children?: Node[]
  }
  const visit = (node: Node): boolean =>
    (node.type === 'list' && node.ordered === true) ||
    (node.type === 'code' && runnable.has(node.lang ?? '')) ||
    (node.children ?? []).some(visit)
  return visit(fromMarkdown(body) as Node)
}
/** Every task page with steps carries `agent:`, the prompt its "let your agent do it" panel copies. */
export function checkAgentPrompts(
  pages: Array<{ file: string; body: string; data: Record<string, unknown> }>,
) {
  const missing = pages
    .filter((page) =>
      taskFolders.some((folder) => page.file.startsWith(folder)),
    )
    .filter((page) => hasSteps(page.body))
    .filter(
      (page) => typeof page.data.agent !== 'string' || !page.data.agent.trim(),
    )
    .map((page) => page.file)
  if (missing.length)
    throw new Error(
      `Pages with steps need an agent: prompt in their frontmatter: ${missing.join(', ')}`,
    )
}
/** Quickstart pages whose runnable examples (CLI, TypeScript, Python, Rust) all run against a real daemon in CI. */
export const quickstartPages = [
  'docs/get-started/quickstart.md',
  'docs/get-started/cli.md',
  'docs/get-started/python.md',
  'docs/get-started/rust.md',
  'docs/get-started/typescript.md',
]
/** The pages whose code blocks run against a real hermitboxd in CI (control/tools/site-callers.ts). */
export const callerPages = [
  ...quickstartPages,
  'docs/get-started/http.md',
  'docs/guides/webhooks.md',
  'docs/integrations/claude.md',
  'docs/integrations/codex.md',
  'docs/integrations/cursor.md',
  'docs/integrations/github-actions.md',
  'docs/integrations/mcp.md',
  'docs/integrations/rivet-harness.md',
  'docs/integrations/vscode.md',
]
/** The caller pages that configure an agent's MCP client. */
export const mcpPages = [
  'integrations/mcp',
  'integrations/claude',
  'integrations/cursor',
  'integrations/codex',
  'integrations/vscode',
]
/** A shell block on a quickstart page that invokes the Hermitbox CLI (not an installer or package install). */
const runnableQuickstartShell =
  /(?:^|[;|&(]\s*)(?:~\/\.local\/bin\/)?hermitbox\s/m
export function callerBlocks() {
  return sourceFiles()
    .filter((file) => callerPages.includes(file))
    .map((file) => {
      const document = fromMarkdown(source(file).body)
      type Node = {
        type: string
        lang?: string | null
        value?: string
        children?: Node[]
      }
      const codes: Array<{ language: string; code: string }> = []
      const visit = (node: Node) => {
        if (node.type === 'code') {
          if (!node.lang || !node.value)
            throw new Error(`Unlabelled or empty caller block: ${file}`)
          codes.push({ language: node.lang, code: node.value })
        }
        for (const child of node.children ?? []) visit(child)
      }
      visit(document)
      if (quickstartPages.includes(file)) {
        const runnableBlocks = codes.filter(
          ({ language, code }) =>
            language === 'ts' ||
            language === 'python' ||
            language === 'rust' ||
            (language === 'sh' && runnableQuickstartShell.test(code)),
        )
        if (runnableBlocks.length < 2)
          throw new Error(
            `Quickstart page needs a quickstart and showcase block: ${file}`,
          )
        return {
          file,
          id: routeId(file),
          codes: runnableBlocks,
          steps: [],
        }
      }
      const steps = document.children
        .filter((node) => node.type === 'list')
        .filter((node) => node.ordered)
      if (
        codes.length !== 1 ||
        steps.length !== 1 ||
        steps[0]?.children.length !== 3
      )
        throw new Error(`Caller guide needs three steps and one block: ${file}`)
      return {
        file,
        id: routeId(file),
        codes,
        steps: steps.map((list) => list.children.length),
      }
    })
}
