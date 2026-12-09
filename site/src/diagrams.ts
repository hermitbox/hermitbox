// SPDX-License-Identifier: AGPL-3.0-only
/** Draws each Mermaid block (`.hb-diagram`, its source in a code frame from `markdown.ts`) as an
 * SVG in the page, with Mermaid itself, on each of the client router's page loads. Mermaid loads
 * only on a page that has a diagram. The drawing takes the design system's tokens through CSS
 * variables, so it follows the theme switch without being drawn again. A block Mermaid can't draw
 * keeps its frame, so the reader still has the source. Not for the source itself: the page's
 * Markdown twin, `llms-full.txt` and the frame's copy button keep it as written. */

type Mermaid = typeof import('mermaid').default

/** The drawing in the design system's terms: boxes and lines like its data sheets, names in
 * the mono type of their first column, and edge labels in that of their headers. */
const tokens = `
  .label, .nodeLabel, .edgeLabel, span, p, text { font-family: var(--font-mono); }
  .node rect, .node polygon, .node circle, .node ellipse, .node path {
    fill: var(--surface); stroke: var(--border-strong); stroke-width: 1px;
  }
  .nodeLabel, .node .label, .node .label p, .node text { color: var(--ink); fill: var(--ink); }
  .cluster rect { fill: var(--surface-sunk); stroke: var(--border); stroke-width: 1px; }
  .cluster-label, .cluster-label span, .cluster text { color: var(--ink-subtle); fill: var(--ink-subtle); }
  .flowchart-link, .edgePath .path, .relation, .messageLine0, .messageLine1 {
    stroke: var(--ink-subtle); stroke-width: 1px;
  }
  .marker, .arrowheadPath, marker path { fill: var(--ink-subtle); stroke: var(--ink-subtle); }
  .edgeLabel, .edgeLabel p, .edgeLabel span, .labelBkg {
    color: var(--ink-subtle); background-color: var(--bg); fill: var(--ink-subtle); font-size: 12px;
  }
  .edgeLabel rect { fill: var(--bg); opacity: 1; }
`

let loading: Promise<Mermaid> | undefined
let count = 0

function load(): Promise<Mermaid> {
  loading ??= import('mermaid').then(({ default: mermaid }) => {
    const mono = getComputedStyle(document.documentElement)
      .getPropertyValue('--font-mono')
      .trim()
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: 'base',
      // Mermaid's own default since 12 is ELK, which the bundle leaves out (src/no-elk.ts).
      layout: 'dagre',
      look: 'classic',
      flowchart: {
        nodeSpacing: 32,
        rankSpacing: 40,
        padding: 12,
        minNodeWidth: 0,
      },
      fontFamily: mono,
      themeVariables: { fontFamily: mono, fontSize: '13px' },
      themeCSS: tokens,
    })
    return mermaid
  })
  return loading
}

/** Labels are measured as they are drawn, so the mono face is loaded first. */
async function fonts() {
  const mono = getComputedStyle(document.documentElement)
    .getPropertyValue('--font-mono')
    .trim()
  try {
    await Promise.all([
      document.fonts.load(`13px ${mono}`),
      document.fonts.load(`12px ${mono}`),
    ])
  } catch {}
}

async function draw(figure: HTMLElement) {
  const frame = figure.querySelector<HTMLElement>('.hb-frame')
  const source =
    figure.querySelector<HTMLElement>('[data-copy-text]')?.dataset.copyText
  if (!frame || !source || figure.dataset.drawn !== undefined) return
  figure.dataset.drawn = ''
  figure.setAttribute('aria-busy', 'true')
  try {
    const [mermaid] = await Promise.all([load(), fonts()])
    const { svg, bindFunctions } = await mermaid.render(
      `hb-diagram-${++count}`,
      source,
    )
    const drawing = document.createElement('div')
    drawing.className = 'hb-diagram__svg'
    drawing.innerHTML = svg
    const picture = drawing.querySelector('svg')
    const width = picture?.viewBox.baseVal.width
    // A wide drawing shrinks to the column down to a size its labels can still be read at, and
    // scrolls sideways below that, as a wide table does.
    if (picture && width)
      picture.style.minWidth = `${Math.round(width * READABLE)}px`
    bindFunctions?.(drawing)
    frame.hidden = true
    figure.append(drawing)
  } catch (error) {
    console.error('A diagram could not be drawn; its source stays shown', error)
    delete figure.dataset.drawn
  } finally {
    figure.removeAttribute('aria-busy')
  }
}

/** The smallest scale a drawing takes before it scrolls: 13px names stay at about 9px, which a
 * phone's screen still shows sharp; below it, a drawing scrolls. */
const READABLE = 0.66

document.addEventListener('astro:page-load', () => {
  for (const figure of document.querySelectorAll<HTMLElement>(
    '[data-hb-diagram="mermaid"]',
  ))
    void draw(figure)
})
