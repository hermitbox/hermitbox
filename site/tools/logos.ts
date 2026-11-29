// SPDX-License-Identifier: AGPL-3.0-only
/** The docs sidebar's product logos: each source SVG in logos/ (as its owner publishes it, listed
 * with its source and digest in logos/sources.json) rasterised onto the sidebar's 12×12 grid and
 * written to src/logos.ts as unit-rect path data, the form the design system's icons take.
 *
 * The drawn elements (all painted ones unless sources.json names them by index) are fitted to the
 * grid by their bounds with their proportions kept, and a cell is on when they cover at least the
 * logo's threshold of it, sampled 16×16 per cell. Fills follow their fill rule, strokes their
 * width, and transforms are applied; colours, masks, clips and filters are not, so a mark is drawn
 * in one colour. A logo whose `cells` names a cell map in logos/ (12 lines of 12 `#` or `.`, set
 * by hand against the source at 8×) takes that map instead: it is that logo's recorded source of
 * truth, and its source's digest is still checked. `bun tools/logos.ts` writes src/logos.ts,
 * `--check` (and the site build) fails when a source's digest or the generated file differs,
 * `--list <name>` prints a source's elements with their indices, and `--raster <name>` prints the
 * rasterised grid a cell map starts from. Not for choosing which page shows a logo, which
 * src/tree-icons.ts does, and not for the design system's own icons. */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5'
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
  /** Where the file comes from: its owner's URL and, for an archive, the file in it. */
  source: string
  /** The day the source was read. */
  read: string
  /** The share of a cell the mark must cover to fill it. */
  threshold: number
  /** The elements drawn, by their index in `--list`; every painted element when left out. */
  draw?: number[]
  /** A cell map in logos/ that replaces the rasterised grid. */
  cells?: string
}
type Point = [number, number]
type Matrix = [number, number, number, number, number, number]
type Subpath = { points: Point[]; closed: boolean }
/** One geometry element, in its own coordinates, with what it paints. */
export type Shape = {
  index: number
  tag: string
  subpaths: Subpath[]
  matrix: Matrix
  inverse: Matrix
  fill?: 'nonzero' | 'evenodd'
  stroke?: number
  /** Inside defs, a mask, a clip path or another element that never paints by itself. */
  hidden: boolean
}

const identity: Matrix = [1, 0, 0, 1, 0, 0]
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
]
const invert = (m: Matrix): Matrix => {
  const det = m[0] * m[3] - m[1] * m[2]
  if (!det) throw new Error('A logo element has a flat transform')
  return [
    m[3] / det,
    -m[1] / det,
    -m[2] / det,
    m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ]
}
const apply = (m: Matrix, [x, y]: Point): Point => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
]
const numbers = (text: string) =>
  (text.match(/[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) ?? []).map(Number)

/** An SVG transform list as one matrix. */
export function transformMatrix(text: string | undefined) {
  let matrix = identity
  for (const [, name, args] of (text ?? '').matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const v = numbers(args)
    const radians = ((v[0] ?? 0) * Math.PI) / 180
    const step: Record<string, () => Matrix> = {
      matrix: () => v as Matrix,
      translate: () => [1, 0, 0, 1, v[0], v[1] ?? 0],
      scale: () => [v[0], 0, 0, v[1] ?? v[0], 0, 0],
      rotate: () => {
        const [c, s] = [Math.cos(radians), Math.sin(radians)]
        const [cx, cy] = [v[1] ?? 0, v[2] ?? 0]
        return multiply(multiply([1, 0, 0, 1, cx, cy], [c, s, -s, c, 0, 0]), [
          1,
          0,
          0,
          1,
          -cx,
          -cy,
        ])
      },
      skewX: () => [1, 0, Math.tan(radians), 1, 0, 0],
      skewY: () => [1, Math.tan(radians), 0, 1, 0, 0],
    }
    if (!step[name]) throw new Error(`Logo transform ${name} is not supported`)
    matrix = multiply(matrix, step[name]())
  }
  return matrix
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
  A: 7,
  Z: 0,
}

/** Points along an elliptical arc, from the SVG endpoint form (SVG 1.1 appendix F.6). */
function arcPoints(
  from: Point,
  [rxIn, ryIn, angle, large, sweep, x, y]: number[],
): Point[] {
  let [rx, ry] = [Math.abs(rxIn), Math.abs(ryIn)]
  if (!rx || !ry || (from[0] === x && from[1] === y)) return [[x, y]]
  const phi = (angle * Math.PI) / 180
  const [cos, sin] = [Math.cos(phi), Math.sin(phi)]
  const dx = (from[0] - x) / 2
  const dy = (from[1] - y) / 2
  const x1 = cos * dx + sin * dy
  const y1 = -sin * dx + cos * dy
  const scale = x1 ** 2 / rx ** 2 + y1 ** 2 / ry ** 2
  if (scale > 1) [rx, ry] = [rx * Math.sqrt(scale), ry * Math.sqrt(scale)]
  const sign = large === sweep ? -1 : 1
  const factor =
    sign *
    Math.sqrt(
      Math.max(
        0,
        (rx ** 2 * ry ** 2 - rx ** 2 * y1 ** 2 - ry ** 2 * x1 ** 2) /
          (rx ** 2 * y1 ** 2 + ry ** 2 * x1 ** 2),
      ),
    )
  const cx1 = (factor * rx * y1) / ry
  const cy1 = (-factor * ry * x1) / rx
  const cx = cos * cx1 - sin * cy1 + (from[0] + x) / 2
  const cy = sin * cx1 + cos * cy1 + (from[1] + y) / 2
  const start = Math.atan2((y1 - cy1) / ry, (x1 - cx1) / rx)
  let delta = Math.atan2((-y1 - cy1) / ry, (-x1 - cx1) / rx) - start
  if (sweep && delta < 0) delta += 2 * Math.PI
  if (!sweep && delta > 0) delta -= 2 * Math.PI
  const steps = Math.max(4, Math.ceil((Math.abs(delta) / Math.PI) * 24))
  return Array.from({ length: steps }, (_, i): Point => {
    if (i === steps - 1) return [x, y]
    const t = start + (delta * (i + 1)) / steps
    const [ex, ey] = [rx * Math.cos(t), ry * Math.sin(t)]
    return [cos * ex - sin * ey + cx, sin * ex + cos * ey + cy]
  })
}

/** SVG path data as subpaths, curves and arcs flattened. */
export function pathSubpaths(d: string) {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g)
  if (!tokens) return []
  const subpaths: Subpath[] = []
  let current: Point[] = []
  let at: Point = [0, 0]
  let start: Point = [0, 0]
  let control: Point | undefined
  let controlKind = ''
  let index = 0
  let command = ''
  const end = (closed: boolean) => {
    if (current.length > 1) subpaths.push({ points: current, closed })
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
    // Arc flags may be written without separators ("a1 1 0 011 1").
    if (upper === 'A')
      for (const flag of [3, 4]) {
        const token = tokens[index + flag]
        if (token && /^[01]\d/.test(token))
          tokens.splice(index + flag, 1, token[0], token.slice(1))
      }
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
      end(false)
      next = point(0)
      start = next
      current.push(next)
      // Pairs after a moveto are linetos.
      command = relative ? 'l' : 'L'
    } else if (upper === 'L') {
      next = point(0)
      current.push(next)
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
    } else if (upper === 'T') {
      next = point(0)
      nextControl = reflected('Q')
      curve([at, nextControl, next])
    } else if (upper === 'A') {
      next = point(5)
      current.push(...arcPoints(at, [...values.slice(0, 5), ...next]))
    } else {
      end(true)
      next = start
    }
    control = nextControl
    controlKind = 'CS'.includes(upper) ? 'C' : 'QT'.includes(upper) ? 'Q' : ''
    at = next
  }
  end(false)
  return subpaths
}

const ellipse = (cx: number, cy: number, rx: number, ry: number) =>
  Array.from({ length: 96 }, (_, i): Point => {
    const t = (i / 96) * 2 * Math.PI
    return [cx + rx * Math.cos(t), cy + ry * Math.sin(t)]
  })

/** A rect with its rounded corners, as SVG sizes them. */
function rectPoints(get: (name: string) => number | undefined): Point[] {
  const [x, y] = [get('x') ?? 0, get('y') ?? 0]
  const [width, height] = [get('width') ?? 0, get('height') ?? 0]
  const rx = Math.min(get('rx') ?? get('ry') ?? 0, width / 2)
  const ry = Math.min(get('ry') ?? get('rx') ?? 0, height / 2)
  if (!rx || !ry)
    return [
      [x, y],
      [x + width, y],
      [x + width, y + height],
      [x, y + height],
    ]
  const corner = (cx: number, cy: number, from: number): Point[] =>
    Array.from({ length: 13 }, (_, i): Point => {
      const t = from + (i / 12) * (Math.PI / 2)
      return [cx + rx * Math.cos(t), cy + ry * Math.sin(t)]
    })
  return [
    ...corner(x + width - rx, y + ry, -Math.PI / 2),
    ...corner(x + width - rx, y + height - ry, 0),
    ...corner(x + rx, y + height - ry, Math.PI / 2),
    ...corner(x + rx, y + ry, Math.PI),
  ]
}

const geometry = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'polygon',
  'polyline',
  'line',
  'text',
])
/** Containers whose content paints only through a reference, never by itself. */
const unpainted = new Set([
  'defs',
  'mask',
  'clipPath',
  'pattern',
  'symbol',
  'marker',
  'linearGradient',
  'radialGradient',
  'filter',
])
type Style = Record<string, string>
const inherited = ['fill', 'fill-rule', 'stroke', 'stroke-width']

/** Every geometry element of an SVG in document order, with its transform and paint. */
export function svgShapes(svg: string) {
  const fragment = parseFragment(svg)
  const classes = new Map<string, Style>()
  const declarations = (text: string): Style =>
    Object.fromEntries(
      text
        .split(';')
        .map((part) => part.split(':').map((item) => item.trim()))
        .filter(([name, value]) => name && value),
    )
  const visit = (node: Tree.ChildNode, each: (node: Tree.Element) => void) => {
    if (!('tagName' in node)) return
    each(node)
    const children =
      node.tagName === 'template' ? [] : (node.childNodes as Tree.ChildNode[])
    for (const child of children) visit(child, each)
  }
  const roots = fragment.childNodes as Tree.ChildNode[]
  for (const root of roots)
    visit(root, (node) => {
      if (node.tagName !== 'style') return
      const text = node.childNodes
        .map((child) => ('value' in child ? child.value : ''))
        .join('')
      for (const [, selectors, body] of text.matchAll(/([^{}]+)\{([^}]*)\}/g))
        for (const selector of selectors.split(','))
          if (/^\s*\.[\w-]+\s*$/.test(selector))
            classes.set(selector.trim().slice(1), declarations(body))
    })
  const shapes: Shape[] = []
  const walk = (
    node: Tree.ChildNode,
    parent: { matrix: Matrix; style: Style; hidden: boolean },
  ) => {
    if (!('tagName' in node)) return
    const attrs = Object.fromEntries(
      node.attrs.map((attr) => [attr.name, attr.value]),
    )
    const own: Style = {}
    for (const name of inherited) if (attrs[name]) own[name] = attrs[name]
    for (const name of (attrs.class ?? '').split(/\s+/))
      Object.assign(own, classes.get(name))
    Object.assign(own, declarations(attrs.style ?? ''))
    const style = { ...parent.style, ...own }
    const matrix = multiply(parent.matrix, transformMatrix(attrs.transform))
    const hidden =
      parent.hidden ||
      unpainted.has(node.tagName) ||
      own.display === 'none' ||
      attrs.display === 'none'
    if (geometry.has(node.tagName)) {
      const get = (name: string) =>
        attrs[name] === undefined ? undefined : numbers(attrs[name])[0]
      const list = numbers(attrs.points ?? '')
      const pairs = Array.from(
        { length: list.length / 2 },
        (_, i): Point => [list[2 * i], list[2 * i + 1]],
      )
      const subpaths: Record<string, () => Subpath[]> = {
        path: () => pathSubpaths(attrs.d ?? ''),
        rect: () => [{ points: rectPoints(get), closed: true }],
        circle: () => [
          {
            points: ellipse(
              get('cx') ?? 0,
              get('cy') ?? 0,
              get('r') ?? 0,
              get('r') ?? 0,
            ),
            closed: true,
          },
        ],
        ellipse: () => [
          {
            points: ellipse(
              get('cx') ?? 0,
              get('cy') ?? 0,
              get('rx') ?? 0,
              get('ry') ?? 0,
            ),
            closed: true,
          },
        ],
        polygon: () => [{ points: pairs, closed: true }],
        polyline: () => [{ points: pairs, closed: false }],
        line: () => [
          {
            points: [
              [get('x1') ?? 0, get('y1') ?? 0],
              [get('x2') ?? 0, get('y2') ?? 0],
            ],
            closed: false,
          },
        ],
        text: () => [],
      }
      const width = numbers(style['stroke-width'] ?? '1')[0] ?? 1
      shapes.push({
        index: shapes.length,
        tag: node.tagName,
        subpaths: subpaths[node.tagName](),
        matrix,
        inverse: invert(matrix),
        fill:
          style.fill === 'none'
            ? undefined
            : style['fill-rule'] === 'evenodd'
              ? 'evenodd'
              : 'nonzero',
        stroke:
          style.stroke && style.stroke !== 'none' && width > 0
            ? width
            : undefined,
        hidden,
      })
    }
    for (const child of node.childNodes as Tree.ChildNode[])
      walk(child, { matrix, style, hidden })
  }
  for (const root of roots)
    walk(root, { matrix: identity, style: {}, hidden: false })
  return shapes
}

/** Whether a point (in the shape's own coordinates) is painted by its fill or its stroke. */
function paints(shape: Shape, [x, y]: Point) {
  let winding = 0
  let crossings = 0
  for (const { points, closed } of shape.subpaths)
    for (let i = 0; i < points.length; i++) {
      const last = i === points.length - 1
      const [x0, y0] = points[i]
      const [x1, y1] = points[last ? 0 : i + 1]
      if (shape.stroke && (closed || !last)) {
        const [dx, dy] = [x1 - x0, y1 - y0]
        const length = dx * dx + dy * dy
        const t = length
          ? Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / length))
          : 0
        if (Math.hypot(x - x0 - t * dx, y - y0 - t * dy) <= shape.stroke / 2)
          return true
      }
      if (!shape.fill || (y0 <= y ? y1 <= y : y1 > y)) continue
      const cross = (x1 - x0) * (y - y0) - (x - x0) * (y1 - y0)
      if (y1 > y0 && cross > 0) winding++
      else if (y1 <= y0 && cross < 0) winding--
      else continue
      crossings++
    }
  return shape.fill === 'evenodd' ? crossings % 2 === 1 : winding !== 0
}

/** The shapes a logo draws: those `draw` names, or every painted one. */
export function drawnShapes(svg: string, draw?: number[]) {
  const shapes = svgShapes(svg)
  const chosen = draw
    ? draw.map((index) => {
        if (!shapes[index]) throw new Error(`A logo has no element ${index}`)
        return shapes[index]
      })
    : shapes.filter((shape) => !shape.hidden && (shape.fill || shape.stroke))
  for (const shape of chosen)
    if (shape.tag === 'text')
      throw new Error('A logo draws text, which has no outline to rasterise')
  if (!chosen.some((shape) => shape.subpaths.length))
    throw new Error('A logo draws nothing')
  return chosen
}

/** Each cell's covered share, the drawn shapes fitted to the grid by their bounds. */
export function coverage(svg: string, draw?: number[]) {
  const shapes = drawnShapes(svg, draw)
  const corners = shapes.flatMap((shape) => {
    const pad = (shape.stroke ?? 0) / 2
    return shape.subpaths.flatMap(({ points }) =>
      points.flatMap(([x, y]) =>
        [
          [x - pad, y - pad],
          [x + pad, y - pad],
          [x - pad, y + pad],
          [x + pad, y + pad],
        ].map((point) => apply(shape.matrix, point as Point)),
      ),
    )
  })
  const xs = corners.map(([x]) => x)
  const ys = corners.map(([, y]) => y)
  const box = {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  }
  const scale = grid / Math.max(box.width, box.height)
  const left = (grid - box.width * scale) / 2
  const top = (grid - box.height * scale) / 2
  return Array.from({ length: grid }, (_, row) =>
    Array.from({ length: grid }, (_, column) => {
      let hits = 0
      for (let sy = 0; sy < samples; sy++)
        for (let sx = 0; sx < samples; sx++) {
          const point: Point = [
            box.x + (column + (sx + 0.5) / samples - left) / scale,
            box.y + (row + (sy + 0.5) / samples - top) / scale,
          ]
          if (
            shapes.some((shape) => paints(shape, apply(shape.inverse, point)))
          )
            hits++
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

export const logoCells = (svg: string, threshold: number, draw?: number[]) =>
  coverage(svg, draw).map((row) => row.map((share) => share >= threshold))

const sourcesPath = join(site, 'logos/sources.json')
const outputPath = join(site, 'src/logos.ts')
export const readSources = () =>
  JSON.parse(readFileSync(sourcesPath, 'utf8')) as Record<string, LogoSource>

/** A source's text, after checking its digest. */
function sourceText(logo: LogoSource) {
  const bytes = readFileSync(join(site, 'logos', logo.file))
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== logo.sha256)
    throw new Error(`logos/${logo.file} differs from logos/sources.json`)
  return bytes.toString('utf8')
}

/** A cell map: 12 lines of 12 cells, `#` filled and `.` empty. */
export function readCellMap(text: string, file = 'cell map') {
  const rows = text.replace(/\n$/, '').split('\n')
  if (rows.length !== grid || rows.some((row) => !/^[#.]{12}$/.test(row)))
    throw new Error(`${file} is not 12 lines of 12 # or . cells`)
  return rows.map((row) => [...row].map((cell) => cell === '#'))
}

/** A logo's cells: its cell map when it has one, else its source rasterised. */
export function sourceCells(logo: LogoSource) {
  const text = sourceText(logo)
  if (!logo.cells) return logoCells(text, logo.threshold, logo.draw)
  return readCellMap(
    readFileSync(join(site, 'logos', logo.cells), 'utf8'),
    `logos/${logo.cells}`,
  )
}

/** src/logos.ts as the converter writes it, after checking every source's digest. */
export function renderLogos(sources = readSources()) {
  const entries = Object.entries(sources).sort(([a], [b]) => a.localeCompare(b))
  const lines = entries.map(([name, logo]) => {
    if (Object.hasOwn(treeIcons, name))
      throw new Error(`Logo ${name} has the name of a design system icon`)
    const cells = sourceCells(logo)
    const key = /^[a-z]+$/.test(name) ? name : `'${name}'`
    // Biome keeps a key of four characters or fewer on its value's line.
    return `  ${key}:${key.length > 4 ? '\n    ' : ' '}'${cellPath(cells)}',`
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
  const list = process.argv.indexOf('--list')
  const raster = process.argv.indexOf('--raster')
  if (raster > 0) {
    const logo = readSources()[process.argv[raster + 1]]
    if (!logo)
      throw new Error('--raster takes a logo name from logos/sources.json')
    for (const row of logoCells(sourceText(logo), logo.threshold, logo.draw))
      console.log(row.map((cell) => (cell ? '#' : '.')).join(''))
  } else if (list > 0) {
    const logo = readSources()[process.argv[list + 1]]
    if (!logo)
      throw new Error('--list takes a logo name from logos/sources.json')
    for (const shape of svgShapes(sourceText(logo)))
      console.log(
        shape.index,
        shape.tag,
        shape.hidden ? 'hidden' : 'shown',
        shape.fill ? `fill ${shape.fill}` : 'no fill',
        shape.stroke ? `stroke ${shape.stroke}` : 'no stroke',
      )
  } else if (process.argv.includes('--check')) checkLogos()
  else writeFileSync(outputPath, renderLogos())
}
