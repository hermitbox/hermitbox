// SPDX-License-Identifier: AGPL-3.0-only
/** The docs sidebar's product logos: each source SVG in logos/ (as its owner publishes it, listed
 * with its source and digest in logos/sources.json) rasterised onto the sidebar's 12×12 grid and
 * written to src/logos.ts as unit-rect path data, the form the design system's icons take. A cell
 * is on when the mark covers at least its threshold of it, sampled 16×16 per cell with the SVG's
 * nonzero fill rule. `bun tools/logos.ts` writes src/logos.ts; `--check` (and the site build)
 * fails when a source's digest or the generated file differs. Not for choosing which page shows
 * a logo, which src/tree-icons.ts does, and not for the design system's own icons. */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { treeIcons } from '../src/tree-icons.ts'
import { site } from './sources.ts'

/** The sidebar icon grid, in cells. */
export const grid = 12
const samples = 16
const curveSteps = 24

export type LogoSource = {
  /** The file in logos/, byte for byte as published. */
  file: string
  sha256: string
  /** Where the file comes from: its owner's URL, package or commit. */
  source: string
  /** The day the source and its owner's terms were read. */
  read: string
  /** The share of a cell the mark must cover to fill it. */
  threshold: number
}
type Point = [number, number]

/** The path data and viewBox of a single-colour SVG: every `<path d>`, drawn together. */
export function svgShape(svg: string) {
  const box = svg.match(/viewBox="([^"]+)"/)?.[1]
  if (!box) throw new Error('A logo source has no viewBox')
  const [x, y, width, height] = box
    .trim()
    .split(/[\s,]+/)
    .map(Number)
  const paths = [...svg.matchAll(/<path\b[^>]*\sd="([^"]+)"/g)].map(
    (match) => match[1],
  )
  if (!paths.length) throw new Error('A logo source has no path')
  if (/<(?:circle|rect|ellipse|polygon|polyline|line)\b/.test(svg))
    throw new Error('A logo source has shapes other than paths')
  return { box: { x, y, width, height }, d: paths.join(' ') }
}

const commandArity: Record<string, number> = {
  M: 2,
  L: 2,
  H: 1,
  V: 1,
  C: 6,
  S: 4,
  Q: 4,
  T: 2,
  Z: 0,
}

/** SVG path data as closed polygons, curves flattened. Arcs are refused: no source uses one. */
export function pathPolygons(d: string) {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g)
  if (!tokens) return []
  const polygons: Point[][] = []
  let current: Point[] = []
  let at: Point = [0, 0]
  let start: Point = [0, 0]
  let control: Point | undefined
  let controlKind = ''
  let index = 0
  let command = ''
  const close = () => {
    if (current.length > 2) polygons.push(current)
    current = []
  }
  const curve = (points: Point[]) => {
    for (let step = 1; step <= curveSteps; step++) {
      const t = step / curveSteps
      let level = points
      while (level.length > 1)
        level = level
          .slice(1)
          .map(
            (point, i): Point => [
              level[i][0] + (point[0] - level[i][0]) * t,
              level[i][1] + (point[1] - level[i][1]) * t,
            ],
          )
      current.push(level[0])
    }
  }
  while (index < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[index])) command = tokens[index++]
    const upper = command.toUpperCase()
    const arity = commandArity[upper]
    if (arity === undefined)
      throw new Error(`Logo path command ${command} is not supported`)
    const relative = command !== upper
    const values = tokens.slice(index, index + arity).map(Number)
    if (values.length < arity || values.some(Number.isNaN))
      throw new Error(`Logo path command ${command} lacks its numbers`)
    index += arity
    const point = (i: number): Point =>
      relative
        ? [at[0] + values[i], at[1] + values[i + 1]]
        : [values[i], values[i + 1]]
    // S reflects only a cubic's last control point, T only a quadratic's.
    const reflected = (kind: string): Point =>
      control && controlKind === kind
        ? [2 * at[0] - control[0], 2 * at[1] - control[1]]
        : at
    if (upper !== 'M' && !current.length) current.push(at)
    let next = at
    let nextControl: Point | undefined
    if (upper === 'M') {
      close()
      next = point(0)
      start = next
      current.push(next)
      // Pairs after a moveto are linetos.
      command = relative ? 'l' : 'L'
    } else if (upper === 'L' || upper === 'T') {
      next = point(0)
      if (upper === 'T') {
        nextControl = reflected('Q')
        curve([at, nextControl, next])
      } else current.push(next)
    } else if (upper === 'H') {
      next = [relative ? at[0] + values[0] : values[0], at[1]]
      current.push(next)
    } else if (upper === 'V') {
      next = [at[0], relative ? at[1] + values[0] : values[0]]
      current.push(next)
    } else if (upper === 'C') {
      nextControl = point(2)
      next = point(4)
      curve([at, point(0), nextControl, next])
    } else if (upper === 'S') {
      nextControl = point(0)
      next = point(2)
      curve([at, reflected('C'), nextControl, next])
    } else if (upper === 'Q') {
      nextControl = point(0)
      next = point(2)
      curve([at, nextControl, next])
    } else {
      close()
      next = start
      current.push(start)
    }
    control = nextControl
    controlKind =
      upper === 'C' || upper === 'S'
        ? 'C'
        : upper === 'Q' || upper === 'T'
          ? 'Q'
          : ''
    at = next
  }
  close()
  return polygons
}

/** Nonzero winding of a point against every polygon. */
const inside = (polygons: Point[][], x: number, y: number) => {
  let winding = 0
  for (const polygon of polygons)
    for (let i = 0; i < polygon.length; i++) {
      const [x0, y0] = polygon[i]
      const [x1, y1] = polygon[(i + 1) % polygon.length]
      if (y0 <= y ? y1 <= y : y1 > y) continue
      const cross = (x1 - x0) * (y - y0) - (x - x0) * (y1 - y0)
      if (y1 > y0 && cross > 0) winding++
      else if (y1 <= y0 && cross < 0) winding--
    }
  return winding !== 0
}

/** Each cell's covered share, the viewBox fitted to the grid with its proportions kept. */
export function coverage(svg: string) {
  const { box, d } = svgShape(svg)
  const polygons = pathPolygons(d)
  const scale = grid / Math.max(box.width, box.height)
  const left = (grid - box.width * scale) / 2
  const top = (grid - box.height * scale) / 2
  return Array.from({ length: grid }, (_, row) =>
    Array.from({ length: grid }, (_, column) => {
      let hits = 0
      for (let sy = 0; sy < samples; sy++)
        for (let sx = 0; sx < samples; sx++) {
          const x = box.x + (column + (sx + 0.5) / samples - left) / scale
          const y = box.y + (row + (sy + 0.5) / samples - top) / scale
          if (inside(polygons, x, y)) hits++
        }
      return hits / samples ** 2
    }),
  )
}

/** Cells as the design system's icons draw them: one unit-high rect per run, row by row. */
export function cellPath(cells: boolean[][]) {
  const runs: string[] = []
  cells.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue
      let width = 1
      while (row[x + width]) width++
      runs.push(`M${x} ${y}h${width}v1h-${width}z`)
      x += width - 1
    }
  })
  return runs.join('')
}

export const logoCells = (svg: string, threshold: number) =>
  coverage(svg).map((row) => row.map((share) => share >= threshold))

const sourcesPath = join(site, 'logos/sources.json')
const outputPath = join(site, 'src/logos.ts')
export const readSources = () =>
  JSON.parse(readFileSync(sourcesPath, 'utf8')) as Record<string, LogoSource>

/** src/logos.ts as the converter writes it, after checking every source's digest. */
export function renderLogos(sources = readSources()) {
  const entries = Object.entries(sources).sort(([a], [b]) => a.localeCompare(b))
  const lines = entries.map(([name, logo]) => {
    if (Object.hasOwn(treeIcons, name))
      throw new Error(`Logo ${name} has the name of a design system icon`)
    const bytes = readFileSync(join(site, 'logos', logo.file))
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== logo.sha256)
      throw new Error(`logos/${logo.file} differs from logos/sources.json`)
    const path = cellPath(logoCells(bytes.toString('utf8'), logo.threshold))
    return `  ${/^[a-z]+$/.test(name) ? name : `'${name}'`}:\n    '${path}',`
  })
  return [
    // REUSE-IgnoreStart
    '// SPDX-License-Identifier: AGPL-3.0-only',
    // REUSE-IgnoreEnd
    '/** Generated by tools/logos.ts from logos/sources.json: never edited by hand. Each product',
    " * logo as 12×12 pixel path data, in the form of the design system's icons. */",
    '',
    '/** Each logo, by the name src/tree-icons.ts uses for it. */',
    'export const logoIcons = {',
    ...lines,
    '} as const',
    '',
  ].join('\n')
}

/** The committed src/logos.ts is what the sources make today. */
export function checkLogos(rendered = renderLogos()) {
  if (readFileSync(outputPath, 'utf8') !== rendered)
    throw new Error(
      'src/logos.ts differs from what tools/logos.ts makes of logos/: run bun tools/logos.ts',
    )
}

if (import.meta.main) {
  if (process.argv.includes('--check')) checkLogos()
  else writeFileSync(outputPath, renderLogos())
}
