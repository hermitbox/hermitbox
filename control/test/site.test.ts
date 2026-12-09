// SPDX-License-Identifier: AGPL-3.0-only
/** Site acceptance regressions: a missing or changed canonical page and broken rendered links
 * must fail. Private fixtures exercise symlink refusal and address validation without publishing. */
import { expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { tabRuns } from '../../site/src/code-tabs.ts'
import { logoIcons } from '../../site/src/logos.ts'
import { checkSidebarIcons, treeIcon } from '../../site/src/tree-icons.ts'
import { checkLinks } from '../../site/tools/html.ts'
import { titled, withoutFrame } from '../../site/tools/llms.ts'
import {
  checkLogos,
  logoIcon,
  readSources,
  renderLogos,
  transformPath,
} from '../../site/tools/logos.ts'
import {
  checkAgentPrompts,
  hasSteps,
  root,
  site,
  source,
  sourceFiles,
  verifySources,
} from '../../site/tools/sources.ts'
import { HERMITBOX_VERSION } from '../src/generated/release.ts'
import { siteAddress, welcomeConnectGuides } from '../src/site-address.ts'

test('canonical page coverage and body drift fail the site check', () => {
  const entries = sourceFiles().map((file) => ({
    id: source(file).id,
    body: source(file).body,
    filePath: relative(site, join(root, file)),
  }))
  expect(verifySources(entries)).toHaveLength(entries.length)
  expect(() => verifySources(entries.slice(1))).toThrow(
    'Page missing from site',
  )
  const altered = entries.map((entry, index) =>
    index ? entry : { ...entry, body: `${entry.body}Changed text` },
  )
  expect(() => verifySources(altered)).toThrow('differs from canonical source')
  const first = entries[0]
  if (!first) throw new Error('Expected canonical documentation')
  expect(() => verifySources([...entries, first])).toThrow('repeated page')
})

test('rendered local files and anchors are required', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hermitbox-site-links-'))
  try {
    writeFileSync(
      join(directory, 'index.html'),
      '<a href="missing/">Missing page</a>',
    )
    expect(() => checkLinks(directory)).toThrow('Broken link')
    writeFileSync(
      join(directory, 'index.html'),
      '<a href="#missing">Missing anchor</a>',
    )
    expect(() => checkLinks(directory)).toThrow('Broken anchor')
    writeFileSync(
      join(directory, 'index.html'),
      '<a href="#present">Here</a><h1 id="present">Present</h1>',
    )
    expect(checkLinks(directory)).toBe(1)
    symlinkSync(join(directory, 'index.html'), join(directory, 'linked.html'))
    expect(() => checkLinks(directory)).toThrow('symlink')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('canonical source walks refuse links before reading them', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hermitbox-site-source-'))
  try {
    mkdirSync(join(directory, 'docs'))
    writeFileSync(join(directory, 'outside.md'), '# Outside')
    symlinkSync(
      join(directory, 'outside.md'),
      join(directory, 'docs/linked.md'),
    )
    expect(() => sourceFiles(directory)).toThrow('source is a symlink')
    rmSync(join(directory, 'docs/linked.md'))
    mkdirSync(join(directory, 'sdk'))
    symlinkSync(join(directory, 'docs'), join(directory, 'sdk/typescript'))
    expect(() => sourceFiles(directory)).toThrow('source is a symlink')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('site addresses preserve base paths and refuse credential-bearing URLs', () => {
  expect(siteAddress()).toEqual({
    origin: undefined,
    prefix: '/',
    configured: undefined,
  })
  expect(siteAddress('https://docs.example.test/guide').configured).toBe(
    'https://docs.example.test/guide/',
  )
  for (const url of [
    'https://key@docs.example.test/',
    'javascript:alert(1)',
    'https://docs.example.test/?key=secret',
    'https://docs.example.test/#key',
  ])
    expect(() => siteAddress(url)).toThrow()
})

test('welcome guide URLs name existing canonical pages of the running version', () => {
  const ids = new Set(sourceFiles().map((file) => source(file).id))
  expect(welcomeConnectGuides()).toEqual([])
  for (const guide of welcomeConnectGuides(
    'https://docs.example.test/manual/',
  )) {
    expect(ids.has(guide.id)).toBe(true)
    expect(guide.url).toBe(
      `https://docs.example.test/manual/v${HERMITBOX_VERSION}/${guide.id}/`,
    )
  }
  expect(() => siteAddress('private-not-a-url')).toThrow()
  try {
    siteAddress('private-not-a-url')
  } catch (error) {
    expect(String(error)).not.toContain('private-not-a-url')
    expect(Object.hasOwn(error as object, 'input')).toBe(false)
  }
})

test("a README's GitHub frame stays out of its Markdown twin", () => {
  const art = (name: string) =>
    `<p align="center">\n  <img alt="" src="https://example.invalid/.github/assets/${name}.png">\n</p>`
  const body = [
    art('header-light'),
    '# Title',
    '<p>\n  <a href="https://example.invalid/">Home</a> ·\n  <a href="https://example.invalid/docs">Docs</a>\n</p>',
    'Body text.',
    art('divider-light'),
    'Part of [the project](https://example.invalid/).',
  ].join('\n\n')
  expect(withoutFrame(body)).toBe('# Title\n\nBody text.')
  expect(withoutFrame('# Title\n\nBody text.')).toBe('# Title\n\nBody text.')
})

test('a twin without its own title opens with the page title and description', () => {
  expect(titled('## Install', 'Hermitbox', 'Sandboxes.')).toBe(
    '# Hermitbox\n\nSandboxes.\n\n## Install',
  )
  expect(titled('## Install', 'Hermitbox')).toBe('# Hermitbox\n\n## Install')
  expect(titled('# Install\n\nBody.', 'Other')).toBe('# Install\n\nBody.')
  // A licence comment before the page's own title neither hides it nor repeats it.
  // REUSE-IgnoreStart
  const licence = '<!-- SPDX-License-Identifier: AGPL-3.0-only -->'
  // REUSE-IgnoreEnd
  expect(titled(`${licence}\n# Install\n\nBody.`, 'Install', 'Body.')).toBe(
    '# Install\n\nBody.',
  )
})

test('a task page with steps needs an agent prompt, named in the failure', () => {
  expect(hasSteps('1. Install it.\n2. Run it.')).toBe(true)
  expect(hasSteps('```sh\nhermitbox run -- echo hello\n```')).toBe(true)
  expect(hasSteps('```json\n{}\n```\n\n- A list.')).toBe(false)
  const steps = '1. Install it.\n2. Run it.'
  expect(() =>
    checkAgentPrompts([
      { file: 'docs/guides/steps.md', body: steps, data: {} },
    ]),
  ).toThrow('docs/guides/steps.md')
  expect(() =>
    checkAgentPrompts([
      { file: 'docs/hosting/blank.md', body: steps, data: { agent: ' ' } },
    ]),
  ).toThrow('docs/hosting/blank.md')
  checkAgentPrompts([
    { file: 'docs/guides/steps.md', body: steps, data: { agent: 'Do it.' } },
    { file: 'docs/concepts/steps.md', body: steps, data: {} },
    { file: 'docs/guides/prose.md', body: 'Only prose.', data: {} },
  ])
})

test('adjacent examples in different SDK languages share one tabbed frame', () => {
  const next = [false, true, true, true, true]
  // TypeScript, Python and Rust in a row are one group; a shell block is never tabbed.
  expect(
    tabRuns(['typescript', 'python', 'rust', 'shell', 'typescript'], next),
  ).toEqual([[0, 1, 2]])
  // A repeated language starts a new group, and a lone block stays as it is.
  expect(
    tabRuns(['typescript', 'python', 'typescript', 'python', 'rust'], next),
  ).toEqual([
    [0, 1],
    [2, 3, 4],
  ])
  // Prose between two blocks keeps them apart.
  expect(
    tabRuns(['typescript', 'python', 'rust'], [false, false, true]),
  ).toEqual([[1, 2]])
})

test('every sidebar entry resolves to an icon, named in the failure', () => {
  const map = {
    groups: { Guides: 'book' },
    pages: {
      index: 'home',
      'guides/webhooks': 'webhook',
      'guides/new': 'stamp',
    },
  }
  const guides = {
    label: 'Guides',
    items: [
      { label: 'Webhooks', link: '/guides/webhooks/' },
      { label: 'A new guide', link: '/guides/new/' },
    ],
  }
  checkSidebarIcons([{ label: 'Introduction', link: '/' }, guides], map)
  // A page not in the map takes its section's icon, which repeats the section's.
  expect(() =>
    checkSidebarIcons([{ label: 'Introduction', link: '/' }, guides], {
      ...map,
      pages: { index: 'home', 'guides/webhooks': 'webhook' },
    }),
  ).toThrow(`"A new guide" repeats the section's book`)
  // Two pages under one section never share a design icon.
  expect(() =>
    checkSidebarIcons([{ label: 'Introduction', link: '/' }, guides], {
      ...map,
      pages: { ...map.pages, 'guides/new': 'webhook' },
    }),
  ).toThrow(`"A new guide" repeats "Webhooks"'s webhook`)
  // A product logo is an icon name like the design system's.
  checkSidebarIcons([{ label: 'Introduction', link: '/' }, guides], {
    ...map,
    pages: { ...map.pages, 'guides/webhooks': 'cursor' },
  })
  expect(() =>
    checkSidebarIcons([{ label: 'Changelog', link: '/changelog/' }, guides], {
      ...map,
      pages: { 'guides/webhooks': 'webhook', 'guides/new': 'stamp' },
    }),
  ).toThrow('page "Changelog" (/changelog/)')
  expect(() =>
    checkSidebarIcons(
      [
        { label: 'Introduction', link: '/' },
        { ...guides, label: 'Recipes' },
      ],
      {
        ...map,
        groups: {},
      },
    ),
  ).toThrow('section "Recipes"')
  expect(() =>
    checkSidebarIcons([{ label: 'Introduction', link: '/' }, guides], {
      ...map,
      pages: { ...map.pages, 'guides/webhooks': 'not-an-icon' },
    }),
  ).toThrow('page "Webhooks"')
  expect(() =>
    checkSidebarIcons([{ label: 'Introduction', link: '/' }], map),
  ).toThrow('mapped page guides/webhooks is not in the sidebar')
})

test('the sidebar logos are what the converter makes of their sources', () => {
  checkLogos()
  const cursor = treeIcon('cursor')
  expect(cursor).toContain(`viewBox="${logoIcons.cursor.viewBox}"`)
  expect(cursor).toContain(logoIcons.cursor.paths[0].d)
  expect(cursor).toContain('fill="currentColor"')
  expect(cursor).not.toContain('crispEdges')
  expect(() => checkLogos(`${renderLogos()}\n`)).toThrow('src/logos.ts')
  const sources = readSources()
  expect(() =>
    renderLogos({
      cursor: { ...sources.cursor, sha256: '0'.repeat(64) },
    }),
  ).toThrow('logos/cursor.svg differs')
  expect(() => renderLogos({ cloud: sources.cursor })).toThrow(
    'design system icon',
  )
})

test('a logo is its source vector, transformed, chosen and knocked out', () => {
  // Path data without a transform is kept byte for byte, with its fill rule.
  const d = 'M1.5.5h9v9h-9zm2 2v5h5v-5z'
  expect(
    logoIcon(
      `<svg viewBox="0 0 99 99"><path fill-rule="evenodd" d="${d}"/></svg>`,
    ),
  ).toEqual({ viewBox: '1.5 0.5 9 9', paths: [{ d, evenodd: true }] })
  // Transforms are applied exactly, arcs included; a mirror flips an arc's sweep.
  expect(transformPath('M0 0h2a1 1 0 0 1 1 1z', [2, 0, 0, 3, 10, 20])).toBe(
    'M10 20L14 20A2 3 0 0 1 16 23Z',
  )
  expect(transformPath('M0 0a1 1 0 0 1 1 1', [-1, 0, 0, 1, 0, 0])).toBe(
    'M0 0A1 1 0 0 0 -1 1',
  )
  // A stroked rect is its band; a lockup draws only the elements named.
  const tile =
    '<svg><rect width="10" height="10" fill="#000"/><rect x="2" y="2" width="6" height="6" fill="none" stroke="#fff" stroke-width="2"/><path d="M4.5 4.5h1v1h-1z" fill="#fff"/><text>Name</text></svg>'
  const knocked = logoIcon(tile, [0], [1, 2])
  expect(knocked.viewBox).toBe('0 0 10 10')
  expect(knocked.paths).toEqual([
    {
      d: 'M0 0H10V10H0ZM1 1H9V9H1ZM3 3H7V7H3ZM4.5 4.5h1v1h-1z',
      evenodd: true,
    },
  ])
  expect(logoIcon(tile, [2]).viewBox).toBe('4.5 4.5 1 1')
  expect(() => logoIcon(tile)).toThrow('text')
  expect(() => logoIcon(tile, [9])).toThrow('no element 9')
  expect(() => logoIcon('<svg><path stroke="#000" d="M0 0h1"/></svg>')).toThrow(
    'stroke',
  )
})
