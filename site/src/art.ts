// SPDX-License-Identifier: AGPL-3.0-only
/** The docs chrome's 12×12 pixel icons, each the path of the design system's own icon copied
 * verbatim (version 1795921795-7d11), and the one way they are drawn: as inline SVG markup for
 * components, or as a hast node for the Markdown plugins. Not for the agent panel's art, which
 * agent.ts holds, and not for new icons, which the design system draws. */

export const paths = {
  menu: 'M1 2h10v1h-10zM1 3h10v1h-10zM1 5h10v1h-10zM1 6h10v1h-10zM1 8h10v1h-10zM1 9h10v1h-10z',
  external:
    'M6 1h5v1h-5zM8 2h3v1h-3zM7 3h1v1h-1zM9 3h2v1h-2zM6 4h1v1h-1zM10 4h1v1h-1zM1 5h3v1h-3zM5 5h1v1h-1zM1 6h1v1h-1zM4 6h1v1h-1zM1 7h1v1h-1zM7 7h1v1h-1zM1 8h1v1h-1zM7 8h1v1h-1zM1 9h7v1h-7z',
  file: 'M1 1h6v1h-6zM1 2h1v1h-1zM6 2h2v1h-2zM1 3h1v1h-1zM6 3h1v1h-1zM8 3h1v1h-1zM1 4h1v1h-1zM6 4h4v1h-4zM1 5h1v1h-1zM9 5h1v1h-1zM1 6h1v1h-1zM3 6h5v1h-5zM9 6h1v1h-1zM1 7h1v1h-1zM9 7h1v1h-1zM1 8h1v1h-1zM3 8h4v1h-4zM9 8h1v1h-1zM1 9h9v1h-9z',
  shell:
    'M0 1h12v1h-12zM0 2h1v1h-1zM11 2h1v1h-1zM0 3h1v1h-1zM2 3h1v1h-1zM11 3h1v1h-1zM0 4h1v1h-1zM3 4h1v1h-1zM11 4h1v1h-1zM0 5h1v1h-1zM4 5h1v1h-1zM11 5h1v1h-1zM0 6h1v1h-1zM3 6h1v1h-1zM11 6h1v1h-1zM0 7h1v1h-1zM2 7h1v1h-1zM5 7h4v1h-4zM11 7h1v1h-1zM0 8h1v1h-1zM11 8h1v1h-1zM0 9h12v1h-12z',
  copy: 'M4 1h7v1h-7zM4 2h1v1h-1zM10 2h1v1h-1zM1 3h7v1h-7zM10 3h1v1h-1zM1 4h1v1h-1zM7 4h1v1h-1zM10 4h1v1h-1zM1 5h1v1h-1zM7 5h1v1h-1zM10 5h1v1h-1zM1 6h1v1h-1zM7 6h4v1h-4zM1 7h1v1h-1zM7 7h1v1h-1zM1 8h1v1h-1zM7 8h1v1h-1zM1 9h7v1h-7z',
  note: 'M2 1h8v1h-8zM1 2h1v1h-1zM10 2h1v1h-1zM0 3h1v1h-1zM5 3h2v1h-2zM11 3h1v1h-1zM0 4h1v1h-1zM11 4h1v1h-1zM0 5h1v1h-1zM4 5h3v1h-3zM11 5h1v1h-1zM0 6h1v1h-1zM5 6h2v1h-2zM11 6h1v1h-1zM0 7h1v1h-1zM5 7h2v1h-2zM11 7h1v1h-1zM0 8h1v1h-1zM4 8h4v1h-4zM11 8h1v1h-1zM1 9h1v1h-1zM10 9h1v1h-1zM2 10h8v1h-8z',
  tip: 'M10 2h2v1h-2zM9 3h2v1h-2zM8 4h2v1h-2zM0 5h2v1h-2zM7 5h2v1h-2zM1 6h2v1h-2zM6 6h2v1h-2zM2 7h2v1h-2zM5 7h2v1h-2zM3 8h3v1h-3zM4 9h1v1h-1z',
  caution:
    'M5 1h2v1h-2zM4 2h4v1h-4zM4 3h1v1h-1zM7 3h1v1h-1zM3 4h2v1h-2zM7 4h2v1h-2zM3 5h1v1h-1zM5 5h2v1h-2zM8 5h1v1h-1zM2 6h2v1h-2zM5 6h2v1h-2zM8 6h2v1h-2zM2 7h1v1h-1zM9 7h1v1h-1zM1 8h2v1h-2zM5 8h2v1h-2zM9 8h2v1h-2zM1 9h10v1h-10z',
} as const
export type Icon = keyof typeof paths
/** Each aside's icon; the design system draws danger with the caution mark. */
export const asideIcon = {
  note: 'note',
  tip: 'tip',
  caution: 'caution',
  danger: 'caution',
} as const satisfies Record<string, Icon>

export const icon = (name: Icon) =>
  `<svg class="hb-icon" width="12" height="12" viewBox="0 0 12 12" shape-rendering="crispEdges" aria-hidden="true"><path fill="currentColor" d="${paths[name]}"/></svg>`

export const iconNode = (name: Icon) => ({
  type: 'element' as const,
  tagName: 'svg',
  properties: {
    class: 'hb-icon',
    width: '12',
    height: '12',
    viewBox: '0 0 12 12',
    'shape-rendering': 'crispEdges',
    'aria-hidden': 'true',
  },
  children: [
    {
      type: 'element' as const,
      tagName: 'path',
      properties: { fill: 'currentColor', d: paths[name] },
      children: [],
    },
  ],
})
