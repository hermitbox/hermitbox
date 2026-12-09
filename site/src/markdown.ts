// SPDX-License-Identifier: AGPL-3.0-only
/** The Markdown pages in the design system's docs parts, at build time: every code block in a
 * code frame (`.hb-frame`, a title strip and a copy button, a coral `$` before each shell command),
 * a Mermaid block's frame inside the figure `diagrams.ts` draws it in (`.hb-diagram`), every table
 * a data sheet (`.hb-dtable`), `:::note` and its kind as `.hb-aside` with a mono
 * label, long inline code marked `long`, and each heading's anchor as the margin `#`. Not for the
 * canonical Markdown, which stays as written, and not for anything the pages say. */
import type { AstroUserConfig } from 'astro'
import Slugger from 'github-slugger'
import { asideIcon, icon, iconNode } from './art.ts'

type Properties = Record<string, unknown>
type Node = {
  type: string
  tagName?: string
  value?: string
  properties?: Properties
  children?: Node[]
}
type Context = {
  setProperty(node: Node, key: string, value: unknown): void
  prependChild(node: Node, child: Node): void
  textContent(node: Node): string
}
const element = (
  tagName: string,
  properties: Properties,
  children: Node[] = [],
): Node => ({ type: 'element', tagName, properties, children })
const text = (value: string): Node => ({ type: 'text', value })
const classes = (node: Node) => {
  const value = node.properties?.className ?? node.properties?.class
  return Array.isArray(value)
    ? value.map(String)
    : String(value ?? '')
        .split(/\s+/)
        .filter(Boolean)
}

/** The strip's name for each language: the shell is "shell", the rest their own name. */
const labels: Record<string, string> = {
  sh: 'shell',
  bash: 'shell',
  shell: 'shell',
  ts: 'typescript',
  js: 'javascript',
  py: 'python',
  txt: 'text',
  text: 'text',
  plaintext: 'text',
}
const shell = (lang: string) => labels[lang] === 'shell'
/** Prose (an agent prompt, a list of words) wraps; code keeps its lines. */
const prose = (lang: string) => labels[lang] === 'text'
/** A Mermaid block is a diagram, drawn in the page from its source. */
export const diagram = (lang: string) => lang === 'mermaid'

/** The 1-based lines of a shell block that start a command: not blank, not a comment, and not
 * inside a quote or after a backslash that carries the line before on. */
export function commandLines(code: string) {
  const starts = new Set<number>()
  let quote = ''
  let carried = false
  code.split('\n').forEach((line, index) => {
    const open = quote !== '' || carried
    const trimmed = line.trim()
    if (!open && trimmed && !trimmed.startsWith('#')) starts.add(index + 1)
    carried = false
    for (let at = 0; at < line.length; at++) {
      const char = line[at]
      if (quote === "'") {
        if (char === "'") quote = ''
      } else if (char === '\\') {
        if (at === line.length - 1) carried = true
        at++
      } else if (quote === '"') {
        if (char === '"') quote = ''
      } else if (char === "'" || char === '"') quote = char
      else if (char === '#' && (at === 0 || /\s/.test(line[at - 1] ?? '')))
        break
    }
  })
  return starts
}

type Shiki = NonNullable<
  NonNullable<AstroUserConfig['markdown']>['shikiConfig']
>
type Transformer = NonNullable<Shiki['transformers']>[number]
type Highlight = {
  source: string
  options: { lang: string }
}
/** A Shiki transformer: the highlighted `<pre>` inside the design system's code frame. */
export const codeFrame: Transformer = {
  name: 'hermitbox-code-frame',
  pre(node) {
    const self = this as unknown as Highlight
    if (prose(self.options.lang))
      node.properties = {
        ...node.properties,
        class: `${classes(node as Node).join(' ')} wrap`,
      }
  },
  line(node, line) {
    const self = this as unknown as Highlight
    if (!shell(self.options.lang) || !commandLines(self.source).has(line))
      return
    const prompt = element('span', { class: 'p', 'aria-hidden': 'true' }, [
      text('$ '),
    ])
    node.children.unshift(prompt as (typeof node.children)[number])
  },
  root(root) {
    const self = this as unknown as Highlight
    const lang = self.options.lang
    const name = labels[lang] ?? lang
    const bar = element('div', { class: 'hb-frame__bar' }, [
      element('span', { class: 'nm' }, [
        iconNode(shell(lang) ? 'shell' : 'file'),
        element('b', {}, [text(name)]),
      ]),
      element(
        'button',
        {
          class: 'hb-frame__copy',
          type: 'button',
          'data-copy-text': self.source.replace(/\n$/, ''),
          'aria-label': `Copy the ${name} block`,
        },
        [iconNode('copy'), element('span', {}, [text('copy')])],
      ),
    ])
    const frame = element('div', { class: 'hb-frame' }, [
      bar,
      ...(root.children as Node[]),
    ])
    // A diagram's source stays in its frame, which `diagrams.ts` replaces with the drawing.
    const block = diagram(lang)
      ? element('figure', { class: 'hb-diagram', 'data-hb-diagram': lang }, [
          frame,
        ])
      : frame
    return { ...root, children: [block as (typeof root.children)[number]] }
  },
}

/** Markdown tables read as the design system's data sheet, scrolling sideways on their own when
 * a narrow screen can't hold them. */
const tables = {
  name: 'hermitbox-tables',
  element: {
    filter: ['table'],
    visit(node: Node) {
      return element('div', { class: 'hb-dtable-scroll' }, [
        {
          ...node,
          properties: {
            ...node.properties,
            class: [...classes(node), 'hb-dtable'].join(' '),
          },
        },
      ])
    },
  },
}

/** Inline code longer than a 320px phone's line holds whole (`long`): the stylesheet lets it wrap
 * at its spaces, where shorter code keeps the design system's single line. A code block's `code`
 * holds highlighted spans, not one run of text, so it is left as it is. */
const LONG_CODE = 24
const inlineCode = {
  name: 'hermitbox-inline-code',
  element: {
    filter: ['code'],
    visit(node: Node) {
      const [only, ...rest] = node.children ?? []
      const value = only?.type === 'text' ? (only.value ?? '') : ''
      if (rest.length > 0 || value.includes('\n')) return
      if (value.length <= LONG_CODE) return
      return {
        ...node,
        properties: {
          ...node.properties,
          class: [...classes(node), 'long'].join(' '),
        },
      }
    },
  },
}

const variants = ['note', 'tip', 'caution', 'danger'] as const
type Directive = {
  name: string
  children: Array<{
    type: string
    data?: { directiveLabel?: boolean }
    children?: unknown[]
  }>
}
const block = (tag: string, properties: Properties, children: unknown[]) => ({
  type: 'paragraph',
  data: { hName: tag, hProperties: properties },
  children,
})
/** `:::note`, `:::tip`, `:::caution` and `:::danger` (Starlight's aside syntax, with an optional
 * `[label]`) as the design system's asides: a lowercase mono label after its pixel icon, and a
 * border all round. Starlight transforms only its own content folder, so the docs do it here. */
const asides = {
  name: 'hermitbox-asides',
  containerDirective(node: Directive) {
    const variant = variants.find((name) => name === node.name)
    if (!variant) return
    const [first, ...rest] = node.children
    const labelled = first?.type === 'paragraph' && first.data?.directiveLabel
    const label = labelled ? (first.children ?? []) : [text(variant)]
    return block(
      'aside',
      { class: `hb-aside hb-aside--${variant}`, 'aria-label': variant },
      [
        block('div', { class: 'hb-aside__hd' }, [
          { type: 'html', value: icon(asideIcon[variant]) },
          ...label,
        ]),
        block(
          'div',
          { class: 'hb-aside__bd' },
          labelled ? rest : node.children,
        ),
      ],
    )
  },
}

/** The design system's margin anchor at the start of each `h2` and `h3`. Ids come from the
 * slugger Astro's own heading-ids step uses, set here so that step keeps them; the anchor has no
 * text (the stylesheet draws its `#`), so headings and the contents list keep their own words. */
const anchors = () => {
  const slugger = new Slugger()
  return {
    name: 'hermitbox-anchors',
    element: {
      filter: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
      visit(node: Node, context: Context) {
        const existing = node.properties?.id
        const id =
          typeof existing === 'string'
            ? existing
            : slugger.slug(context.textContent(node))
        if (typeof existing !== 'string') context.setProperty(node, 'id', id)
        if (node.tagName !== 'h2' && node.tagName !== 'h3') return
        context.prependChild(
          node,
          element('a', {
            class: 'anchor',
            href: `#${id}`,
            'aria-label': 'Link to this section',
          }),
        )
      },
    },
  }
}

export const mdastPlugins = [asides]
export const hastPlugins = [tables, inlineCode, anchors]

/** Code's colours: the design system's four syntax tokens (`--code-keyword`, `--code-string`,
 * `--code-fn`, `--code-comment`) on `--code-bg`, the same deep water in both themes. A shell
 * command's arguments stay plain, as the design system's frames show them. */
export const deepWater = {
  name: 'hermitbox-deep-water',
  type: 'dark' as const,
  colors: {
    'editor.foreground': 'var(--term-ink)',
    'editor.background': 'var(--code-bg)',
  },
  tokenColors: [
    {
      scope: ['comment', 'punctuation.definition.comment'],
      settings: { foreground: 'var(--code-comment)' },
    },
    {
      scope: [
        'keyword',
        'storage',
        'constant.language',
        'support.type.property-name',
        'entity.name.tag',
      ],
      settings: { foreground: 'var(--code-keyword)' },
    },
    {
      scope: ['string', 'punctuation.definition.string', 'markup.inline'],
      settings: { foreground: 'var(--code-string)' },
    },
    {
      scope: [
        'entity.name.function',
        'support.function',
        'entity.name.command',
        'meta.function-call entity.name',
      ],
      settings: { foreground: 'var(--code-fn)' },
    },
    {
      scope: ['string.unquoted.argument', 'keyword.operator'],
      settings: { foreground: 'var(--term-ink)' },
    },
  ],
}
