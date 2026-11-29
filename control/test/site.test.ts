// SPDX-License-Identifier: AGPL-3.0-only
/** Site acceptance regressions: a missing or changed canonical page and broken rendered links
 * must fail. Private fixtures exercise symlink refusal and address validation without publishing. */
import { expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { logoIcons } from '../../site/src/logos.ts'
import { checkSidebarIcons, treeIcon } from '../../site/src/tree-icons.ts'
import { checkLinks } from '../../site/tools/html.ts'
import { titled, withoutFrame } from '../../site/tools/llms.ts'
import {
  cellPath,
  checkLogos,
  logoCells,
  readCellMap,
  readSources,
  renderLogos,
  sourceCells,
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

test('every sidebar entry resolves to an icon, named in the failure', () => {
  const map = {
    groups: { Guides: 'book' },
    pages: { index: 'home', 'guides/webhooks': 'webhook' },
  }
  const guides = {
    label: 'Guides',
    items: [
      { label: 'Webhooks', link: '/guides/webhooks/' },
      // Not in the map: it takes its section's icon.
      { label: 'A new guide', link: '/guides/new/' },
    ],
  }
  checkSidebarIcons([{ label: 'Introduction', link: '/' }, guides], map)
  // A product logo is an icon name like the design system's.
  checkSidebarIcons([{ label: 'Introduction', link: '/' }, guides], {
    ...map,
    pages: { ...map.pages, 'guides/webhooks': 'cursor' },
  })
  expect(() =>
    checkSidebarIcons([{ label: 'Changelog', link: '/changelog/' }, guides], {
      ...map,
      pages: { 'guides/webhooks': 'webhook' },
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
  expect(treeIcon('cursor')).toContain(logoIcons.cursor)
  expect(treeIcon('cursor')).toContain('fill="currentColor"')
  expect(() => checkLogos(`${renderLogos()}\n`)).toThrow('src/logos.ts')
  const sources = readSources()
  expect(() =>
    renderLogos({
      cursor: { ...sources.cursor, sha256: '0'.repeat(64) },
    }),
  ).toThrow('logos/cursor.svg differs')
  // A cell map replaces the rasterised grid, and its source's digest is still checked.
  const mapped = Object.entries(sources).find(([, logo]) => logo.cells)
  if (!mapped) throw new Error('No logo has a cell map')
  const [name, logo] = mapped
  expect(cellPath(sourceCells(logo))).not.toBe(
    cellPath(
      logoCells(
        readFileSync(join(site, 'logos', logo.file), 'utf8'),
        logo.threshold,
        logo.draw,
      ),
    ),
  )
  expect(() =>
    renderLogos({ [name]: { ...logo, sha256: '0'.repeat(64) } }),
  ).toThrow(`logos/${logo.file} differs`)
  expect(readCellMap(`${'#'.repeat(12)}\n`.repeat(12))[11][11]).toBe(true)
  expect(() => readCellMap(`${'#'.repeat(12)}\n`.repeat(11))).toThrow(
    '12 lines',
  )
  expect(() => readCellMap(`${'#x'.repeat(6)}\n`.repeat(12))).toThrow(
    '12 lines',
  )
  expect(() => renderLogos({ cloud: sources.cursor })).toThrow(
    'design system icon',
  )
})

test('a logo is rasterised to unit rects by its covered share', () => {
  // The left half and a sliver along the top: the half fills its cells, the sliver none.
  const svg =
    '<svg viewBox="0 0 24 24"><path d="M0 0h12v24H0z"/><path d="m12 0h12v.5H12Z"/></svg>'
  const cells = logoCells(svg, 0.5)
  expect(cells.every((row) => row.join() === cells[0].join())).toBe(true)
  expect(cellPath(cells)).toStartWith('M0 0h6v1h-6zM0 1h6v1h-6z')
  expect(cellPath(logoCells(svg, 0.01))).toStartWith('M0 0h12v1h-12z')
  // Transforms, arcs, the evenodd rule and strokes, fitted to the grid by their bounds.
  const ring =
    '<svg><g transform="translate(5 5) scale(2)"><path fill-rule="evenodd" d="M0 6a6 6 0 1 0 12 0a6 6 0 1 0-12 0M3 6a3 3 0 1 0 6 0a3 3 0 1 0-6 0"/></g></svg>'
  const hole = logoCells(ring, 0.5)
  expect(hole[6][6]).toBe(false)
  expect(hole[6][1]).toBe(true)
  const outline = logoCells(
    '<svg><rect x="1" y="1" width="10" height="10" fill="none" stroke="black" stroke-width="2"/><rect width="99" height="99" fill="white"/></svg>',
    0.5,
    [0],
  )
  expect(outline[0].every(Boolean)).toBe(true)
  expect(outline[6][6]).toBe(false)
  expect(() =>
    logoCells('<svg><text>OS</text><path d="M0 0h1v1z"/></svg>', 0.5, [0]),
  ).toThrow('text')
  expect(() => logoCells('<svg><path d="M0 0h1v1z"/></svg>', 0.5, [3])).toThrow(
    'no element 3',
  )
})
