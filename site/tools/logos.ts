// SPDX-License-Identifier: AGPL-3.0-only
/** The docs sidebar's product logos: each product's official vector mark, from its source SVG in
 * logos/ (as its owner publishes it, listed with its source and digest in logos/sources.json),
 * written to src/logos.ts as a viewBox and path data that the sidebar draws at icon size in the
 * current colour.
 *
 * A logo draws every painted element of its source, or the elements sources.json names in `draw`
 * (the mark out of a lockup, or a mask's outline), each as its own path with its own fill rule.
 * The elements named in `knock` are cut out of them: they and the drawn ones become one evenodd
 * path, so a light shape over a dark one stays a hole in the one-colour mark. Transforms are
 * applied to the path data; rects, circles, ellipses and polygons become paths, and a stroked
 * rect its exact outline. Path data is otherwise kept as published. The viewBox is the drawn
 * mark's bounds. `bun tools/logos.ts` writes src/logos.ts, `--check` (and the site build) fails
 * when a source's digest or the generated file differs, and `--list <name>` prints a source's
 * elements with their indices. Not for choosing which page shows a logo, which src/tree-icons.ts
 * does, and not for the design system's own icons. */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { treeIcons } from '../src/tree-icons.ts'
import { site } from './sources.ts'

const curveSteps = 24

export type LogoSource = {
  /** The file in logos/, byte for byte as published. */
  file: string
  sha256: string
  /** Where the file comes from: its owner's URL and, for an archive, the file in it. */
  source: string
  /** The day the source was read. */
  read: string
  /** The elements drawn, by their index in `--list`; every painted element when left out. */
  draw?: number[]
  /** Elements cut out of the drawn ones, by their index in `--list`. */
  knock?: number[]
}
/** A logo as the sidebar draws it: its viewBox and its paths, filled in the current colour. */
export type LogoIcon = {
  viewBox: string
  paths: readonly { d: string; evenodd: boolean }[]
}
type Point = [number, number]
type Matrix = [number, number, number, number, number, number]
type Subpath = { points: Point[]; closed: boolean }
/** One geometry element: its painted area as path data in its own coordinates, and its transform. */
export type Shape = {
  index: number
  tag: string
  d: string
  evenodd: boolean
  matrix: Matrix
  /** Whether it paints anything: a fill, or a stroke the converter can outline. */
  paints: boolean
  /** Why it can't be drawn as a vector, when it can't. */
  unsupported?: string
  /** Inside defs, a mask, a clip path or another element that never paints by itself. */
  hidden: boolean
}

const identity: Matrix = [1, 0, 0, 1, 0, 0]
const isIdentity = (m: Matrix) => m.every((value, i) => value === identity[i])
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
]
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

/** A number as path data writes it: at most four decimals, no trailing zeros. */
const format = (value: number) => {
  const text = Number(value.toFixed(4)).toString()
  return text === '-0' ? '0' : text
}

/** Path data with a transform applied: absolute M, L, C, Q, A and Z, curves and arcs exact. */
export function transformPath(d: string, m: Matrix) {
  if (isIdentity(m)) return d
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g)
  if (!tokens) return ''
  const out: string[] = []
  const point = (p: Point) => apply(m, p).map(format).join(' ')
  const det = m[0] * m[3] - m[1] * m[2]
  let at: Point = [0, 0]
  let start: Point = [0, 0]
  let control: Point | undefined
  let controlKind = ''
  let index = 0
  let command = ''
  while (index < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[index])) command = tokens[index++]
    const upper = command.toUpperCase()
    const arity = commandArity[upper]
    if (arity === undefined)
      throw new Error(`Logo path command ${command} is not supported`)
    const relative = command !== upper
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
    const abs = (i: number): Point =>
      relative
        ? [at[0] + values[i], at[1] + values[i + 1]]
        : [values[i], values[i + 1]]
    const reflected = (kind: string): Point =>
      control && controlKind === kind
        ? [2 * at[0] - control[0], 2 * at[1] - control[1]]
        : at
    let next = at
    let nextControl: Point | undefined
    if (upper === 'M') {
      next = abs(0)
      start = next
      out.push(`M${point(next)}`)
      command = relative ? 'l' : 'L'
    } else if (upper === 'L' || upper === 'H' || upper === 'V') {
      next =
        upper === 'L'
          ? abs(0)
          : upper === 'H'
            ? [relative ? at[0] + values[0] : values[0], at[1]]
            : [at[0], relative ? at[1] + values[0] : values[0]]
      out.push(`L${point(next)}`)
    } else if (upper === 'C' || upper === 'S') {
      const first = upper === 'C' ? abs(0) : reflected('C')
      nextControl = upper === 'C' ? abs(2) : abs(0)
      next = upper === 'C' ? abs(4) : abs(2)
      out.push(`C${point(first)} ${point(nextControl)} ${point(next)}`)
    } else if (upper === 'Q' || upper === 'T') {
      nextControl = upper === 'Q' ? abs(0) : reflected('Q')
      next = upper === 'Q' ? abs(2) : abs(0)
      out.push(`Q${point(nextControl)} ${point(next)}`)
    } else if (upper === 'A') {
      next = abs(5)
      // The ellipse's axes after the transform: the eigenvectors of N·Nᵀ, N = M·R(φ)·diag(rx, ry).
      const phi = (values[2] * Math.PI) / 180
      const [c, s] = [Math.cos(phi), Math.sin(phi)]
      const n = [
        (m[0] * c + m[2] * s) * values[0],
        (m[1] * c + m[3] * s) * values[0],
        (-m[0] * s + m[2] * c) * values[1],
        (-m[1] * s + m[3] * c) * values[1],
      ]
      const e = n[0] ** 2 + n[2] ** 2
      const f = n[0] * n[1] + n[2] * n[3]
      const g = n[1] ** 2 + n[3] ** 2
      const half = Math.sqrt(((e - g) / 2) ** 2 + f ** 2)
      let angle = (Math.atan2(2 * f, e - g) / 2) * (180 / Math.PI)
      let rx = Math.sqrt((e + g) / 2 + half)
      let ry = Math.sqrt(Math.max(0, (e + g) / 2 - half))
      // The same ellipse, written with its angle nearest to the x axis.
      if (Math.abs(angle) > 45) {
        ;[rx, ry] = [ry, rx]
        angle -= Math.sign(angle) * 90
      }
      const sweep = det < 0 ? 1 - values[4] : values[4]
      out.push(
        `A${format(rx)} ${format(ry)} ${format(angle)} ${values[3]} ${sweep} ${point(next)}`,
      )
    } else {
      next = start
      out.push('Z')
    }
    control = nextControl
    controlKind = 'CS'.includes(upper) ? 'C' : 'QT'.includes(upper) ? 'Q' : ''
    at = next
  }
  return out.join('')
}

/** A rect, rounded as SVG sizes its corners, as path data. */
function rectPath(
  x: number,
  y: number,
  width: number,
  height: number,
  rxIn: number,
  ryIn: number,
) {
  const rx = Math.min(rxIn, width / 2)
  const ry = Math.min(ryIn, height / 2)
  const [n, e, s, w] = [y, x + width, y + height, x].map(format)
  if (!rx || !ry) return `M${w} ${n}H${e}V${s}H${w}Z`
  const arc = (px: number, py: number) =>
    `A${format(rx)} ${format(ry)} 0 0 1 ${format(px)} ${format(py)}`
  return [
    `M${format(x + rx)} ${n}H${format(x + width - rx)}`,
    `${arc(x + width, y + ry)}V${format(y + height - ry)}`,
    `${arc(x + width - rx, y + height)}H${format(x + rx)}`,
    `${arc(x, y + height - ry)}V${format(y + ry)}${arc(x + rx, y)}Z`,
  ].join('')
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

/** Each geometry element's painted area as path data, from its attributes and paint. */
function outline(
  tag: string,
  attrs: Record<string, string>,
  fill: boolean,
  stroke: number | undefined,
): Pick<Shape, 'd' | 'evenodd' | 'unsupported'> {
  const get = (name: string) =>
    attrs[name] === undefined ? undefined : numbers(attrs[name])[0]
  if (tag === 'rect') {
    const [x, y, width, height] = ['x', 'y', 'width', 'height'].map(
      (name) => get(name) ?? 0,
    )
    const rx = get('rx') ?? get('ry') ?? 0
    const ry = get('ry') ?? get('rx') ?? 0
    if (!stroke)
      return { d: rectPath(x, y, width, height, rx, ry), evenodd: false }
    // A rect's stroke is the band between the rect grown and shrunk by half its width.
    const h = stroke / 2
    const outer = rectPath(
      x - h,
      y - h,
      width + stroke,
      height + stroke,
      rx && rx + h,
      ry && ry + h,
    )
    if (fill) return { d: outer, evenodd: false }
    const inner = rectPath(
      x + h,
      y + h,
      width - stroke,
      height - stroke,
      Math.max(rx - h, 0),
      Math.max(ry - h, 0),
    )
    return { d: outer + inner, evenodd: true }
  }
  const unsupported = stroke
    ? `its ${tag} has a stroke, which has no exact outline here`
    : undefined
  if (tag === 'path') return { d: attrs.d ?? '', evenodd: false, unsupported }
  if (tag === 'circle' || tag === 'ellipse') {
    const [cx, cy] = [get('cx') ?? 0, get('cy') ?? 0]
    const rx = (tag === 'circle' ? get('r') : get('rx')) ?? 0
    const ry = (tag === 'circle' ? get('r') : get('ry')) ?? 0
    const arc = (px: number) =>
      `A${format(rx)} ${format(ry)} 0 1 0 ${format(px)} ${format(cy)}`
    return {
      d: `M${format(cx - rx)} ${format(cy)}${arc(cx + rx)}${arc(cx - rx)}Z`,
      evenodd: false,
      unsupported,
    }
  }
  if (tag === 'polygon' || tag === 'polyline') {
    const list = numbers(attrs.points ?? '')
    const pairs = Array.from(
      { length: list.length / 2 },
      (_, i) => `${format(list[2 * i])} ${format(list[2 * i + 1])}`,
    )
    return {
      d: `M${pairs.join('L')}${tag === 'polygon' ? 'Z' : ''}`,
      evenodd: false,
      unsupported,
    }
  }
  return {
    d: '',
    evenodd: false,
    unsupported: `its ${tag} has no outline to draw`,
  }
}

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
    for (const child of node.childNodes as Tree.ChildNode[]) visit(child, each)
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
      const width = numbers(style['stroke-width'] ?? '1')[0] ?? 1
      const fill = style.fill !== 'none'
      const stroke =
        style.stroke && style.stroke !== 'none' && width > 0 ? width : undefined
      const shape = outline(node.tagName, attrs, fill, stroke)
      shapes.push({
        index: shapes.length,
        tag: node.tagName,
        ...shape,
        evenodd: shape.evenodd || (fill && style['fill-rule'] === 'evenodd'),
        matrix,
        paints: fill || stroke !== undefined,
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

/** The shapes named by index, or every painted shape that shows. */
function pick(shapes: Shape[], indices: number[] | undefined, what: string) {
  const chosen = indices
    ? indices.map((index) => {
        if (!shapes[index]) throw new Error(`A logo has no element ${index}`)
        return shapes[index]
      })
    : shapes.filter((shape) => !shape.hidden && shape.paints)
  for (const shape of chosen)
    if (shape.unsupported)
      throw new Error(
        `A logo ${what} element ${shape.index}, but ${shape.unsupported}`,
      )
  return chosen
}

/** A logo's mark as the sidebar draws it, from its source SVG. */
export function logoIcon(svg: string, draw?: number[], knock?: number[]) {
  const shapes = svgShapes(svg)
  const drawn = pick(shapes, draw, 'draws')
  if (!drawn.length) throw new Error('A logo draws nothing')
  const cut = knock ? pick(shapes, knock, 'cuts out') : []
  const points = drawn.flatMap((shape) =>
    pathSubpaths(shape.d).flatMap(({ points }) =>
      points.map((point) => apply(shape.matrix, point)),
    ),
  )
  const xs = points.map(([x]) => x)
  const ys = points.map(([, y]) => y)
  // The bounds, rounded outward to two decimals.
  const left = Math.floor(Math.min(...xs) * 100) / 100
  const top = Math.floor(Math.min(...ys) * 100) / 100
  const right = Math.ceil(Math.max(...xs) * 100) / 100
  const bottom = Math.ceil(Math.max(...ys) * 100) / 100
  const viewBox = [left, top, right - left, bottom - top].map(format).join(' ')
  const path = (shape: Shape) => transformPath(shape.d, shape.matrix)
  const paths = cut.length
    ? [{ d: [...drawn, ...cut].map(path).join(''), evenodd: true }]
    : drawn.map((shape) => ({ d: path(shape), evenodd: shape.evenodd }))
  return { viewBox, paths } satisfies LogoIcon
}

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

/** src/logos.ts as the converter writes it, after checking every source's digest. */
export function renderLogos(sources = readSources()) {
  const icons = Object.fromEntries(
    Object.entries(sources)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, logo]) => {
        if (Object.hasOwn(treeIcons, name))
          throw new Error(`Logo ${name} has the name of a design system icon`)
        return [name, logoIcon(sourceText(logo), logo.draw, logo.knock)]
      }),
  )
  return [
    // REUSE-IgnoreStart
    '// SPDX-License-Identifier: AGPL-3.0-only',
    // REUSE-IgnoreEnd
    '/** Generated by tools/logos.ts from logos/sources.json: never edited by hand. Each product',
    ' * logo as its official vector mark: a viewBox and path data, drawn in the current colour. */',
    '',
    '/** Each logo, by the name src/tree-icons.ts uses for it. */',
    `export const logoIcons = ${JSON.stringify(icons, null, 2)} as const`,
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
  if (list > 0) {
    const logo = readSources()[process.argv[list + 1]]
    if (!logo)
      throw new Error('--list takes a logo name from logos/sources.json')
    for (const shape of svgShapes(sourceText(logo)))
      console.log(
        shape.index,
        shape.tag,
        shape.hidden ? 'hidden' : 'shown',
        shape.paints ? 'paints' : 'no paint',
        shape.evenodd ? 'evenodd' : 'nonzero',
        shape.unsupported ?? '',
      )
  } else if (process.argv.includes('--check')) checkLogos()
  else writeFileSync(outputPath, renderLogos())
}
