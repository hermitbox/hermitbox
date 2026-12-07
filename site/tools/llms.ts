// SPDX-License-Identifier: AGPL-3.0-only
/** The documentation for agents, after llmstxt.org: `llms.txt` (an index of every page),
 * `llms-full.txt` (every page in one file) and a Markdown twin of each page at its route plus `.md`.
 * Twins are the canonical Markdown with its links made absolute; HTML rendering belongs to Starlight. */
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fromMarkdown } from 'mdast-util-from-markdown'
import type { Page } from './html.ts'
import { address, routePath } from './settings.ts'
import { root, source } from './sources.ts'

type Node = {
  type: string
  depth?: number
  value?: string
  url?: string
  position?: { start: { offset?: number }; end: { offset?: number } }
  children?: Node[]
}

/** Where a page's twin is served, relative to the site's origin. */
export const twinPath = (id: string) =>
  id === 'index'
    ? `${routePath(id)}index.md`
    : `${routePath(id).replace(/\/$/, '')}.md`
const absolute = (path: string) => `${address.origin ?? ''}${path}`
/** A page's "let your agent do it" prompt: its own words, then the address of its Markdown twin,
 * absolute wherever the site's address is configured. */
export const agentPrompt = (agent: string, id: string) =>
  `${agent.trim()} Follow the exact steps in ${absolute(twinPath(id))}.`
/** Puts a page's prompt on a line under its twin's title. */
export function withPrompt(markdown: string, prompt?: string) {
  if (!prompt) return markdown
  const [title, ...rest] = markdown.split('\n')
  return [title, '', `> Let your agent do it: ${prompt}`, ...rest].join('\n')
}
const external = (value: string) => /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(value)

/** Leaves out a README's frame, the header art, link row, divider and closing line, as the HTML does. */
export function withoutFrame(body: string) {
  const nodes = (fromMarkdown(body) as Node).children ?? []
  const art = nodes.filter(
    (node) => node.type === 'html' && node.value?.includes('/.github/assets/'),
  )
  const title = nodes.findIndex(
    (node) => node.type === 'heading' && node.depth === 1,
  )
  if (!art.length || title < 0) return body
  const at = (node: Node | undefined, edge: 'start' | 'end') =>
    node?.position?.[edge].offset ?? 0
  const row = nodes[title + 1]
  const isRow = row?.type === 'html' && /^<p>\s*<a /.test(row.value ?? '')
  const last = art[art.length - 1]
  const end =
    nodes.indexOf(last as Node) > title ? at(last, 'start') : body.length
  const after = isRow ? at(row, 'end') : at(nodes[title], 'end')
  return `${body.slice(at(nodes[title], 'start'), at(nodes[title], 'end'))}${body.slice(after, end)}`.trim()
}

/** Gives a twin whose page carries no `# Title` of its own, such as the splash landing page, its title
 * and description, so every twin opens with an `h1` and a summary. A page's own title can follow
 * an HTML comment, such as its licence line; the twin opens with that title instead, since the
 * HTML shows no comment either. */
export function titled(markdown: string, title: string, description?: string) {
  const body = markdown.replace(/^(?:\s*<!--[\s\S]*?-->)*\s*/, '')
  return /^#\s/.test(body)
    ? body
    : [`# ${title}`, description, markdown].filter(Boolean).join('\n\n')
}

/** Rewrites a page's relative links: another page's to its twin, any other file's to GitHub at `sha`. */
export function twinMarkdown(
  page: Page,
  routes: Map<string, string>,
  sha: string,
) {
  const body = withoutFrame(source(page.file).body)
  const links: Array<{
    start: number
    end: number
    url: string
    kind: string
  }> = []
  const visit = (node: Node) => {
    if (
      (node.type === 'link' || node.type === 'definition') &&
      node.url &&
      !external(node.url)
    ) {
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      if (start !== undefined && end !== undefined)
        links.push({ start, end, url: node.url, kind: node.type })
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(fromMarkdown(body) as Node)
  let out = body
  for (const link of links.sort((a, b) => b.start - a.start)) {
    const target = new URL(link.url, `https://source.invalid/${page.file}`)
    const file = decodeURIComponent(target.pathname.slice(1)).replace(/\/$/, '')
    const twin = routes.get(file) ?? routes.get(`${file}/README.md`)
    let replacement: string
    if (twin) replacement = `${absolute(twin)}${target.hash}`
    else {
      const kind = (() => {
        try {
          return lstatSync(join(root, file)).isDirectory() ? 'tree' : 'blob'
        } catch {
          return 'blob'
        }
      })()
      replacement = `https://github.com/hermitbox/hermitbox/${kind}/${sha}/${file}${target.hash}`
    }
    // The destination follows the label: after the last `](` of a link, after `]:` of a definition.
    // Searching from there leaves a label that repeats its destination (`[tiers.md](tiers.md)`) alone.
    const text = out.slice(link.start, link.end)
    const from =
      link.kind === 'definition' ? text.indexOf(']:') : text.lastIndexOf('](')
    const at = text.indexOf(link.url, Math.max(from, 0))
    if (from < 0 || at < 0)
      throw new Error(
        `Cannot place the destination of ${link.url} in ${page.file}`,
      )
    out =
      out.slice(0, link.start + at) +
      replacement +
      out.slice(link.start + at + link.url.length)
  }
  const left: string[] = []
  const check = (node: Node) => {
    // Without a configured origin, a twin's links are root-relative (`/v0.2.0/tiers.md`), which is resolved.
    const url = node.url
    if (
      (node.type === 'link' || node.type === 'definition') &&
      url &&
      !external(url) &&
      !url.startsWith('/')
    )
      left.push(url)
    for (const child of node.children ?? []) check(child)
  }
  check(fromMarkdown(out) as Node)
  if (left.length)
    throw new Error(
      `Relative links left in the Markdown twin of ${page.file}: ${left.join(', ')}`,
    )
  return out.trim()
}

/** The order agents meet the documentation in: the introduction, then getting started. */
const start = [
  'index',
  'get-started/quickstart',
  'get-started/install',
  'get-started/agents',
  'get-started/connect',
]
/** The sections of llms.txt, in the sidebar's order (site/astro.config.ts). */
const sections: Array<[string, (id: string) => boolean]> = [
  ['Get started', (id) => start.includes(id) || id.startsWith('get-started/')],
  ['Concepts', (id) => id.startsWith('concepts/')],
  ['Guides', (id) => id.startsWith('guides/')],
  ['Showcases', (id) => id.startsWith('showcases/')],
  ['Integrations', (id) => id.startsWith('integrations/')],
  ['Hosting', (id) => id.startsWith('hosting/')],
  ['Reference', () => true],
]
const optional = new Set([
  'decisions',
  'reference/capabilities',
  'reference/protocol',
  'reference/store-lease',
  'reference/bpf',
  'reference/speed',
  'reference/threat-model',
])

export function writeLlms(directory: string, pages: Page[], sha: string) {
  const routes = new Map(pages.map((page) => [page.file, twinPath(page.id)]))
  const entries = pages.map((page) => {
    const { title, data } = source(page.file)
    const description =
      typeof data.description === 'string' ? data.description : undefined
    const markdown = withPrompt(
      titled(twinMarkdown(page, routes, sha), title, description),
      typeof data.agent === 'string'
        ? agentPrompt(data.agent, page.id)
        : undefined,
    )
    const file = join(
      directory,
      twinPath(page.id).slice(routePath('index').length),
    )
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${markdown}\n`)
    return { page, title, description, markdown }
  })
  const used = new Set<string>()
  const rank = (id: string) =>
    start.includes(id) ? start.indexOf(id) : start.length
  const list = (filter: (id: string) => boolean) =>
    [...entries]
      .sort((a, b) => rank(a.page.id) - rank(b.page.id))
      .filter(
        ({ page }) =>
          !used.has(page.id) && !optional.has(page.id) && filter(page.id),
      )
      .map((entry) => {
        used.add(entry.page.id)
        return `- [${entry.title}](${absolute(twinPath(entry.page.id))})${entry.description ? `: ${entry.description}` : ''}`
      })
  const index = [
    '# Hermitbox',
    '',
    '> Hermitbox runs sandboxes on Linux hosts you own. Install it on Linux (`x86_64` or `aarch64`), with no root and no Docker, using `curl -fsSL https://hbx.sh | sh`; it asks nothing. Connect an agent to `hermitbox mcp`, which reads the credentials the installer saved. Each link below is a page as Markdown.',
    '',
    `Everything in one file: ${absolute(`${routePath('index')}llms-full.txt`)}`,
  ]
  for (const [name, filter] of sections) {
    const items = list(filter)
    if (items.length) index.push('', `## ${name}`, '', ...items)
  }
  const extra = entries.filter(({ page }) => optional.has(page.id))
  index.push(
    '',
    '## Optional',
    '',
    ...extra.map(
      (entry) => `- [${entry.title}](${absolute(twinPath(entry.page.id))})`,
    ),
  )
  writeFileSync(join(directory, 'llms.txt'), `${index.join('\n')}\n`)
  const full = entries.map(
    ({ page, markdown }) =>
      `<!-- ${absolute(routePath(page.id))} -->\n\n${markdown}`,
  )
  writeFileSync(
    join(directory, 'llms-full.txt'),
    `${full.join('\n\n---\n\n')}\n`,
  )
  return entries.length
}
