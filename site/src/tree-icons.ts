// SPDX-License-Identifier: AGPL-3.0-only
/** The docs sidebar's icons: the design system's map of a 12×12 pixel icon for every section,
 * subsection and page (Docs › Foundations), each path copied verbatim from its Icons set (version
 * 1795926634-148a), the product logos some integration and hosting pages show instead (logos.ts,
 * made by tools/logos.ts), and the check that fails the build when a sidebar entry has none. A
 * page the map doesn't name takes its section's icon. Not for drawing new icons, which the design
 * system does, and not for the sidebar's order or labels, which astro.config.ts holds. */
import { logoIcons } from './logos.ts'

/** Each icon's pixel path, by its name in the design system. */
export const treeIcons = {
  agent:
    'M5 1h2v1h-2zM5 2h2v1h-2zM2 3h8v1h-8zM1 4h1v1h-1zM10 4h1v1h-1zM1 5h1v1h-1zM3 5h2v1h-2zM7 5h2v1h-2zM10 5h1v1h-1zM1 6h1v1h-1zM3 6h2v1h-2zM7 6h2v1h-2zM10 6h1v1h-1zM1 7h1v1h-1zM10 7h1v1h-1zM1 8h1v1h-1zM4 8h4v1h-4zM10 8h1v1h-1zM2 9h8v1h-8z',
  api: 'M2 1h2v1h-2zM8 1h2v1h-2zM1 2h1v1h-1zM10 2h1v1h-1zM1 3h1v1h-1zM10 3h1v1h-1zM1 4h1v1h-1zM10 4h1v1h-1zM0 5h1v1h-1zM11 5h1v1h-1zM1 6h1v1h-1zM10 6h1v1h-1zM1 7h1v1h-1zM10 7h1v1h-1zM1 8h1v1h-1zM10 8h1v1h-1zM2 9h2v1h-2zM8 9h2v1h-2z',
  arrows:
    'M7 1h1v1h-1zM7 2h2v1h-2zM1 3h9v1h-9zM7 4h2v1h-2zM7 5h1v1h-1zM4 6h1v1h-1zM3 7h2v1h-2zM2 8h9v1h-9zM3 9h2v1h-2zM4 10h1v1h-1z',
  bolt: 'M6 1h3v1h-3zM5 2h3v1h-3zM4 3h3v1h-3zM3 4h7v1h-7zM5 5h3v1h-3zM4 6h3v1h-3zM3 7h3v1h-3zM2 8h2v1h-2zM1 9h1v1h-1z',
  book: 'M0 1h5v1h-5zM7 1h5v1h-5zM0 2h1v1h-1zM5 2h2v1h-2zM11 2h1v1h-1zM0 3h1v1h-1zM2 3h2v1h-2zM5 3h2v1h-2zM8 3h2v1h-2zM11 3h1v1h-1zM0 4h1v1h-1zM5 4h2v1h-2zM11 4h1v1h-1zM0 5h1v1h-1zM2 5h2v1h-2zM5 5h2v1h-2zM8 5h2v1h-2zM11 5h1v1h-1zM0 6h1v1h-1zM5 6h2v1h-2zM11 6h1v1h-1zM0 7h1v1h-1zM2 7h2v1h-2zM5 7h2v1h-2zM8 7h2v1h-2zM11 7h1v1h-1zM0 8h1v1h-1zM5 8h2v1h-2zM11 8h1v1h-1zM0 9h12v1h-12z',
  box: 'M0 1h12v1h-12zM0 2h1v1h-1zM4 2h1v1h-1zM7 2h1v1h-1zM11 2h1v1h-1zM0 3h12v1h-12zM0 4h1v1h-1zM11 4h1v1h-1zM0 5h1v1h-1zM2 5h2v1h-2zM11 5h1v1h-1zM0 6h1v1h-1zM2 6h2v1h-2zM11 6h1v1h-1zM0 7h1v1h-1zM11 7h1v1h-1zM0 8h1v1h-1zM11 8h1v1h-1zM0 9h12v1h-12z',
  branch:
    'M2 1h2v1h-2zM8 1h2v1h-2zM2 2h2v1h-2zM8 2h2v1h-2zM2 3h2v1h-2zM9 3h1v1h-1zM2 4h2v1h-2zM9 4h1v1h-1zM2 5h2v1h-2zM8 5h1v1h-1zM2 6h2v1h-2zM6 6h2v1h-2zM2 7h4v1h-4zM2 8h2v1h-2zM2 9h2v1h-2zM2 10h2v1h-2z',
  browser:
    'M0 1h12v1h-12zM0 2h1v1h-1zM2 2h1v1h-1zM4 2h1v1h-1zM11 2h1v1h-1zM0 3h12v1h-12zM0 4h1v1h-1zM11 4h1v1h-1zM0 5h1v1h-1zM11 5h1v1h-1zM0 6h1v1h-1zM11 6h1v1h-1zM0 7h1v1h-1zM11 7h1v1h-1zM0 8h1v1h-1zM11 8h1v1h-1zM0 9h12v1h-12z',
  checklist:
    'M0 1h2v1h-2zM4 1h8v1h-8zM0 2h2v1h-2zM0 4h2v1h-2zM4 4h8v1h-8zM0 5h2v1h-2zM0 7h2v1h-2zM4 7h8v1h-8zM0 8h2v1h-2zM0 10h2v1h-2zM4 10h5v1h-5zM0 11h2v1h-2z',
  chip: 'M3 1h6v1h-6zM2 2h1v1h-1zM9 2h1v1h-1zM1 3h1v1h-1zM4 3h4v1h-4zM10 3h1v1h-1zM1 4h1v1h-1zM3 4h1v1h-1zM8 4h1v1h-1zM10 4h1v1h-1zM1 5h1v1h-1zM3 5h1v1h-1zM5 5h2v1h-2zM8 5h1v1h-1zM10 5h1v1h-1zM1 6h1v1h-1zM3 6h1v1h-1zM5 6h2v1h-2zM8 6h1v1h-1zM10 6h1v1h-1zM1 7h1v1h-1zM3 7h1v1h-1zM8 7h1v1h-1zM10 7h1v1h-1zM1 8h1v1h-1zM4 8h4v1h-4zM10 8h1v1h-1zM2 9h1v1h-1zM9 9h1v1h-1zM3 10h6v1h-6z',
  ci: 'M4 0h4v1h-4zM2 1h2v1h-2zM8 1h2v1h-2zM1 2h1v1h-1zM10 2h1v1h-1zM1 3h1v1h-1zM8 3h1v1h-1zM10 3h1v1h-1zM0 4h1v1h-1zM7 4h2v1h-2zM11 4h1v1h-1zM0 5h1v1h-1zM2 5h1v1h-1zM6 5h2v1h-2zM11 5h1v1h-1zM0 6h1v1h-1zM2 6h2v1h-2zM5 6h2v1h-2zM11 6h1v1h-1zM0 7h1v1h-1zM3 7h3v1h-3zM11 7h1v1h-1zM1 8h1v1h-1zM4 8h1v1h-1zM10 8h1v1h-1zM1 9h1v1h-1zM10 9h1v1h-1zM2 10h2v1h-2zM8 10h2v1h-2zM4 11h4v1h-4z',
  cloud:
    'M5 3h3v1h-3zM4 4h5v1h-5zM2 5h3v1h-3zM8 5h3v1h-3zM1 6h1v1h-1zM11 6h1v1h-1zM0 7h1v1h-1zM11 7h1v1h-1zM0 8h1v1h-1zM11 8h1v1h-1zM1 9h10v1h-10z',
  code: 'M7 2h1v1h-1zM2 3h2v1h-2zM7 3h3v1h-3zM1 4h2v1h-2zM6 4h1v1h-1zM9 4h2v1h-2zM0 5h2v1h-2zM6 5h1v1h-1zM10 5h2v1h-2zM0 6h2v1h-2zM5 6h1v1h-1zM10 6h2v1h-2zM1 7h2v1h-2zM5 7h1v1h-1zM9 7h2v1h-2zM2 8h3v1h-3zM8 8h2v1h-2zM4 9h1v1h-1z',
  container:
    'M0 2h12v1h-12zM0 3h2v1h-2zM3 3h1v1h-1zM5 3h2v1h-2zM8 3h1v1h-1zM10 3h2v1h-2zM0 4h2v1h-2zM3 4h1v1h-1zM5 4h2v1h-2zM8 4h1v1h-1zM10 4h2v1h-2zM0 5h2v1h-2zM3 5h1v1h-1zM5 5h2v1h-2zM8 5h1v1h-1zM10 5h2v1h-2zM0 6h2v1h-2zM3 6h1v1h-1zM5 6h2v1h-2zM8 6h1v1h-1zM10 6h2v1h-2zM0 7h2v1h-2zM3 7h1v1h-1zM5 7h2v1h-2zM8 7h1v1h-1zM10 7h2v1h-2zM0 8h12v1h-12zM1 9h2v1h-2zM9 9h2v1h-2z',
  cpu: 'M2 0h1v1h-1zM4 0h1v1h-1zM6 0h1v1h-1zM8 0h1v1h-1zM0 2h10v1h-10zM0 3h1v1h-1zM9 3h1v1h-1zM0 4h1v1h-1zM2 4h6v1h-6zM9 4h1v1h-1zM0 5h1v1h-1zM2 5h1v1h-1zM7 5h1v1h-1zM9 5h1v1h-1zM0 6h1v1h-1zM2 6h1v1h-1zM7 6h1v1h-1zM9 6h1v1h-1zM0 7h1v1h-1zM2 7h6v1h-6zM9 7h1v1h-1zM0 8h1v1h-1zM9 8h1v1h-1zM0 9h10v1h-10zM2 11h1v1h-1zM4 11h1v1h-1zM6 11h1v1h-1zM8 11h1v1h-1z',
  crab: 'M2 1h1v1h-1zM9 1h1v1h-1zM2 2h2v1h-2zM8 2h2v1h-2zM3 3h1v1h-1zM5 3h2v1h-2zM8 3h1v1h-1zM1 4h1v1h-1zM4 4h4v1h-4zM10 4h1v1h-1zM1 5h10v1h-10zM0 6h3v1h-3zM4 6h4v1h-4zM9 6h3v1h-3zM2 7h8v1h-8zM1 8h1v1h-1zM3 8h1v1h-1zM8 8h1v1h-1zM10 8h1v1h-1zM0 9h1v1h-1zM3 9h1v1h-1zM8 9h1v1h-1zM11 9h1v1h-1z',
  cube: 'M5 1h2v1h-2zM3 2h2v1h-2zM7 2h2v1h-2zM1 3h2v1h-2zM9 3h2v1h-2zM1 4h3v1h-3zM8 4h3v1h-3zM1 5h1v1h-1zM4 5h4v1h-4zM10 5h1v1h-1zM1 6h1v1h-1zM5 6h2v1h-2zM10 6h1v1h-1zM1 7h1v1h-1zM5 7h2v1h-2zM10 7h1v1h-1zM1 8h2v1h-2zM5 8h2v1h-2zM9 8h2v1h-2zM3 9h6v1h-6zM5 10h2v1h-2z',
  desktop:
    'M0 1h12v1h-12zM0 2h1v1h-1zM11 2h1v1h-1zM0 3h1v1h-1zM11 3h1v1h-1zM0 4h1v1h-1zM11 4h1v1h-1zM0 5h1v1h-1zM11 5h1v1h-1zM0 6h1v1h-1zM11 6h1v1h-1zM0 7h12v1h-12zM5 8h2v1h-2zM3 9h6v1h-6z',
  diagram:
    'M4 1h4v1h-4zM4 2h1v1h-1zM7 2h1v1h-1zM4 3h4v1h-4zM5 4h2v1h-2zM2 5h8v1h-8zM2 6h1v1h-1zM9 6h1v1h-1zM2 7h1v1h-1zM9 7h1v1h-1zM0 8h4v1h-4zM8 8h4v1h-4zM0 9h1v1h-1zM3 9h1v1h-1zM8 9h1v1h-1zM11 9h1v1h-1zM0 10h4v1h-4zM8 10h4v1h-4z',
  download:
    'M5 1h2v1h-2zM5 2h2v1h-2zM5 3h2v1h-2zM3 4h6v1h-6zM4 5h4v1h-4zM5 6h2v1h-2zM0 7h2v1h-2zM10 7h2v1h-2zM0 8h2v1h-2zM10 8h2v1h-2zM0 9h12v1h-12z',
  files:
    'M1 1h6v1h-6zM1 2h1v1h-1zM6 2h2v1h-2zM1 3h1v1h-1zM6 3h1v1h-1zM8 3h1v1h-1zM1 4h1v1h-1zM6 4h4v1h-4zM1 5h1v1h-1zM9 5h1v1h-1zM1 6h1v1h-1zM3 6h5v1h-5zM9 6h1v1h-1zM1 7h1v1h-1zM9 7h1v1h-1zM1 8h1v1h-1zM3 8h4v1h-4zM9 8h1v1h-1zM1 9h9v1h-9z',
  filter:
    'M0 1h12v1h-12zM1 2h10v1h-10zM2 3h8v1h-8zM3 4h6v1h-6zM4 5h4v1h-4zM4 6h4v1h-4zM4 7h4v1h-4zM4 8h4v1h-4zM5 9h3v1h-3zM5 10h3v1h-3z',
  fleet:
    'M0 1h5v1h-5zM7 1h5v1h-5zM0 2h1v1h-1zM2 2h1v1h-1zM4 2h1v1h-1zM7 2h1v1h-1zM9 2h1v1h-1zM11 2h1v1h-1zM0 3h1v1h-1zM4 3h1v1h-1zM7 3h1v1h-1zM11 3h1v1h-1zM0 4h5v1h-5zM7 4h5v1h-5zM0 6h5v1h-5zM7 6h5v1h-5zM0 7h1v1h-1zM2 7h1v1h-1zM4 7h1v1h-1zM7 7h1v1h-1zM9 7h1v1h-1zM11 7h1v1h-1zM0 8h1v1h-1zM4 8h1v1h-1zM7 8h1v1h-1zM11 8h1v1h-1zM0 9h5v1h-5zM7 9h5v1h-5z',
  gauge:
    'M4 1h4v1h-4zM2 2h2v1h-2zM8 2h2v1h-2zM1 3h1v1h-1zM10 3h1v1h-1zM1 4h1v1h-1zM8 4h2v1h-2zM0 5h1v1h-1zM7 5h2v1h-2zM11 5h1v1h-1zM0 6h1v1h-1zM6 6h2v1h-2zM11 6h1v1h-1zM0 7h1v1h-1zM4 7h3v1h-3zM11 7h1v1h-1zM0 8h1v1h-1zM4 8h3v1h-3zM11 8h1v1h-1zM0 9h12v1h-12z',
  globe:
    'M4 1h4v1h-4zM2 2h2v1h-2zM5 2h2v1h-2zM8 2h2v1h-2zM1 3h1v1h-1zM4 3h1v1h-1zM7 3h1v1h-1zM10 3h1v1h-1zM1 4h1v1h-1zM4 4h1v1h-1zM7 4h1v1h-1zM10 4h1v1h-1zM1 5h10v1h-10zM1 6h1v1h-1zM4 6h1v1h-1zM7 6h1v1h-1zM10 6h1v1h-1zM1 7h1v1h-1zM4 7h1v1h-1zM7 7h1v1h-1zM10 7h1v1h-1zM2 8h2v1h-2zM5 8h2v1h-2zM8 8h2v1h-2zM4 9h4v1h-4z',
  home: 'M5 1h2v1h-2zM4 2h4v1h-4zM3 3h2v1h-2zM7 3h2v1h-2zM2 4h2v1h-2zM8 4h2v1h-2zM1 5h2v1h-2zM9 5h2v1h-2zM2 6h1v1h-1zM9 6h1v1h-1zM2 7h1v1h-1zM5 7h2v1h-2zM9 7h1v1h-1zM2 8h1v1h-1zM5 8h2v1h-2zM9 8h1v1h-1zM2 9h8v1h-8z',
  hourglass:
    'M1 1h10v1h-10zM2 2h1v1h-1zM9 2h1v1h-1zM2 3h8v1h-8zM3 4h6v1h-6zM5 5h2v1h-2zM4 6h1v1h-1zM7 6h1v1h-1zM3 7h1v1h-1zM8 7h1v1h-1zM2 8h1v1h-1zM5 8h2v1h-2zM9 8h1v1h-1zM2 9h8v1h-8zM1 10h10v1h-10z',
  key: 'M2 1h4v1h-4zM1 2h1v1h-1zM6 2h1v1h-1zM1 3h1v1h-1zM6 3h1v1h-1zM1 4h1v1h-1zM6 4h1v1h-1zM2 5h4v1h-4zM7 5h1v1h-1zM8 6h1v1h-1zM9 7h1v1h-1zM8 8h3v1h-3zM9 9h1v1h-1z',
  layers:
    'M5 1h2v1h-2zM3 2h2v1h-2zM7 2h2v1h-2zM1 3h2v1h-2zM9 3h2v1h-2zM3 4h2v1h-2zM7 4h2v1h-2zM1 5h1v1h-1zM5 5h2v1h-2zM10 5h1v1h-1zM2 6h2v1h-2zM8 6h2v1h-2zM1 7h1v1h-1zM4 7h4v1h-4zM10 7h1v1h-1zM2 8h2v1h-2zM8 8h2v1h-2zM4 9h4v1h-4z',
  link: 'M2 2h4v1h-4zM8 2h4v1h-4zM1 3h1v1h-1zM6 3h2v1h-2zM11 3h1v1h-1zM0 4h1v1h-1zM5 4h1v1h-1zM8 4h1v1h-1zM11 4h1v1h-1zM0 5h1v1h-1zM4 5h1v1h-1zM9 5h1v1h-1zM11 5h1v1h-1zM0 6h1v1h-1zM2 6h1v1h-1zM7 6h1v1h-1zM11 6h1v1h-1zM0 7h1v1h-1zM3 7h1v1h-1zM6 7h1v1h-1zM11 7h1v1h-1zM0 8h1v1h-1zM4 8h2v1h-2zM10 8h1v1h-1zM0 9h4v1h-4zM6 9h4v1h-4z',
  memory:
    'M0 2h12v1h-12zM0 3h1v1h-1zM11 3h1v1h-1zM0 4h1v1h-1zM2 4h2v1h-2zM5 4h2v1h-2zM8 4h2v1h-2zM11 4h1v1h-1zM0 5h1v1h-1zM2 5h2v1h-2zM5 5h2v1h-2zM8 5h2v1h-2zM11 5h1v1h-1zM0 6h1v1h-1zM11 6h1v1h-1zM0 7h12v1h-12zM1 8h1v1h-1zM3 8h1v1h-1zM5 8h1v1h-1zM7 8h1v1h-1zM9 8h1v1h-1zM1 9h1v1h-1zM3 9h1v1h-1zM5 9h1v1h-1zM7 9h1v1h-1zM9 9h1v1h-1z',
  metrics:
    'M10 1h2v1h-2zM10 2h2v1h-2zM6 3h2v1h-2zM10 3h2v1h-2zM6 4h2v1h-2zM10 4h2v1h-2zM2 5h2v1h-2zM6 5h2v1h-2zM10 5h2v1h-2zM2 6h2v1h-2zM6 6h2v1h-2zM10 6h2v1h-2zM2 7h2v1h-2zM6 7h2v1h-2zM10 7h2v1h-2zM2 8h2v1h-2zM6 8h2v1h-2zM10 8h2v1h-2zM0 9h12v1h-12z',
  pin: 'M4 1h4v1h-4zM3 2h6v1h-6zM2 3h3v1h-3zM7 3h3v1h-3zM2 4h2v1h-2zM8 4h2v1h-2zM2 5h3v1h-3zM7 5h3v1h-3zM3 6h6v1h-6zM3 7h6v1h-6zM4 8h4v1h-4zM5 9h2v1h-2zM5 10h2v1h-2z',
  play: 'M2 1h1v1h-1zM2 2h3v1h-3zM2 3h5v1h-5zM2 4h7v1h-7zM2 5h8v1h-8zM2 6h8v1h-8zM2 7h7v1h-7zM2 8h5v1h-5zM2 9h3v1h-3zM2 10h1v1h-1z',
  plug: 'M3 1h1v1h-1zM8 1h1v1h-1zM3 2h1v1h-1zM8 2h1v1h-1zM2 3h8v1h-8zM2 4h8v1h-8zM2 5h8v1h-8zM3 6h6v1h-6zM4 7h4v1h-4zM5 8h2v1h-2zM5 9h2v1h-2zM5 10h2v1h-2z',
  py: 'M0 1h12v1h-12zM0 2h12v1h-12zM0 3h12v1h-12zM0 4h12v1h-12zM0 5h3v1h-3zM6 5h1v1h-1zM8 5h1v1h-1zM10 5h2v1h-2zM0 6h3v1h-3zM4 6h1v1h-1zM6 6h1v1h-1zM8 6h1v1h-1zM10 6h2v1h-2zM0 7h3v1h-3zM6 7h2v1h-2zM9 7h3v1h-3zM0 8h3v1h-3zM4 8h4v1h-4zM9 8h3v1h-3zM0 9h3v1h-3zM4 9h4v1h-4zM9 9h3v1h-3zM0 10h12v1h-12z',
  scale:
    'M5 1h2v1h-2zM0 2h12v1h-12zM1 3h1v1h-1zM5 3h2v1h-2zM10 3h1v1h-1zM1 4h1v1h-1zM5 4h2v1h-2zM10 4h1v1h-1zM0 5h1v1h-1zM2 5h1v1h-1zM5 5h2v1h-2zM9 5h1v1h-1zM11 5h1v1h-1zM0 6h3v1h-3zM5 6h2v1h-2zM9 6h3v1h-3zM5 7h2v1h-2zM5 8h2v1h-2zM3 9h6v1h-6z',
  server:
    'M0 1h12v1h-12zM0 2h1v1h-1zM2 2h2v1h-2zM10 2h2v1h-2zM0 3h1v1h-1zM2 3h2v1h-2zM11 3h1v1h-1zM0 4h12v1h-12zM0 5h1v1h-1zM2 5h2v1h-2zM10 5h2v1h-2zM0 6h1v1h-1zM2 6h2v1h-2zM11 6h1v1h-1zM0 7h12v1h-12zM0 8h1v1h-1zM2 8h2v1h-2zM10 8h2v1h-2zM0 9h1v1h-1zM2 9h2v1h-2zM11 9h1v1h-1zM0 10h12v1h-12z',
  'server-plus':
    'M0 1h9v1h-9zM0 2h1v1h-1zM2 2h2v1h-2zM8 2h1v1h-1zM0 3h9v1h-9zM0 4h1v1h-1zM2 4h2v1h-2zM8 4h1v1h-1zM0 5h9v1h-9zM8 6h2v1h-2zM8 7h2v1h-2zM6 8h6v1h-6zM8 9h2v1h-2zM8 10h2v1h-2z',
  settings:
    'M5 1h2v1h-2zM2 2h1v1h-1zM4 2h4v1h-4zM9 2h1v1h-1zM3 3h6v1h-6zM2 4h3v1h-3zM7 4h3v1h-3zM1 5h3v1h-3zM8 5h3v1h-3zM1 6h3v1h-3zM8 6h3v1h-3zM2 7h3v1h-3zM7 7h3v1h-3zM3 8h6v1h-6zM2 9h1v1h-1zM4 9h4v1h-4zM9 9h1v1h-1zM5 10h2v1h-2z',
  shield:
    'M0 1h12v1h-12zM0 2h1v1h-1zM11 2h1v1h-1zM0 3h1v1h-1zM5 3h2v1h-2zM11 3h1v1h-1zM0 4h1v1h-1zM4 4h4v1h-4zM11 4h1v1h-1zM0 5h1v1h-1zM5 5h2v1h-2zM11 5h1v1h-1zM1 6h1v1h-1zM10 6h1v1h-1zM1 7h1v1h-1zM10 7h1v1h-1zM2 8h1v1h-1zM9 8h1v1h-1zM3 9h1v1h-1zM8 9h1v1h-1zM4 10h4v1h-4z',
  signpost:
    'M5 1h2v1h-2zM1 2h9v1h-9zM1 3h10v1h-10zM1 4h9v1h-9zM5 5h2v1h-2zM2 6h9v1h-9zM1 7h10v1h-10zM2 8h9v1h-9zM5 9h2v1h-2zM5 10h2v1h-2z',
  stamp:
    'M4 1h4v1h-4zM4 2h4v1h-4zM5 3h2v1h-2zM5 4h2v1h-2zM2 5h8v1h-8zM1 6h10v1h-10zM1 7h10v1h-10zM1 9h10v1h-10z',
  sync: 'M4 1h5v1h-5zM3 2h1v1h-1zM9 2h1v1h-1zM2 3h1v1h-1zM8 3h3v1h-3zM2 4h1v1h-1zM9 4h1v1h-1zM2 6h1v1h-1zM9 6h1v1h-1zM1 7h3v1h-3zM9 7h1v1h-1zM2 8h1v1h-1zM8 8h1v1h-1zM3 9h5v1h-5z',
  tag: 'M0 1h7v1h-7zM0 2h1v1h-1zM7 2h1v1h-1zM0 3h1v1h-1zM2 3h2v1h-2zM8 3h1v1h-1zM0 4h1v1h-1zM2 4h2v1h-2zM9 4h1v1h-1zM0 5h1v1h-1zM10 5h1v1h-1zM0 6h1v1h-1zM11 6h1v1h-1zM1 7h1v1h-1zM10 7h1v1h-1zM2 8h1v1h-1zM9 8h1v1h-1zM3 9h1v1h-1zM8 9h1v1h-1zM4 10h4v1h-4z',
  target:
    'M4 1h4v1h-4zM2 2h2v1h-2zM8 2h2v1h-2zM1 3h1v1h-1zM4 3h4v1h-4zM10 3h1v1h-1zM1 4h1v1h-1zM3 4h1v1h-1zM8 4h1v1h-1zM10 4h1v1h-1zM0 5h1v1h-1zM3 5h1v1h-1zM5 5h2v1h-2zM8 5h1v1h-1zM11 5h1v1h-1zM0 6h1v1h-1zM3 6h1v1h-1zM5 6h2v1h-2zM8 6h1v1h-1zM11 6h1v1h-1zM1 7h1v1h-1zM3 7h1v1h-1zM8 7h1v1h-1zM10 7h1v1h-1zM1 8h1v1h-1zM4 8h4v1h-4zM10 8h1v1h-1zM2 9h2v1h-2zM8 9h2v1h-2zM4 10h4v1h-4z',
  terminal:
    'M0 1h12v1h-12zM0 2h1v1h-1zM11 2h1v1h-1zM0 3h1v1h-1zM2 3h1v1h-1zM11 3h1v1h-1zM0 4h1v1h-1zM3 4h1v1h-1zM11 4h1v1h-1zM0 5h1v1h-1zM4 5h1v1h-1zM11 5h1v1h-1zM0 6h1v1h-1zM3 6h1v1h-1zM11 6h1v1h-1zM0 7h1v1h-1zM2 7h1v1h-1zM5 7h4v1h-4zM11 7h1v1h-1zM0 8h1v1h-1zM11 8h1v1h-1zM0 9h12v1h-12z',
  tiers:
    'M0 1h12v1h-12zM0 2h1v1h-1zM11 2h1v1h-1zM0 3h1v1h-1zM2 3h8v1h-8zM11 3h1v1h-1zM0 4h1v1h-1zM2 4h1v1h-1zM9 4h1v1h-1zM11 4h1v1h-1zM0 5h1v1h-1zM2 5h1v1h-1zM4 5h4v1h-4zM9 5h1v1h-1zM11 5h1v1h-1zM0 6h1v1h-1zM2 6h1v1h-1zM4 6h4v1h-4zM9 6h1v1h-1zM11 6h1v1h-1zM0 7h1v1h-1zM2 7h1v1h-1zM9 7h1v1h-1zM11 7h1v1h-1zM0 8h1v1h-1zM2 8h8v1h-8zM11 8h1v1h-1zM0 9h1v1h-1zM11 9h1v1h-1zM0 10h12v1h-12z',
  tool: 'M7 1h1v1h-1zM10 1h1v1h-1zM7 2h1v1h-1zM10 2h1v1h-1zM7 3h4v1h-4zM6 4h3v1h-3zM5 5h3v1h-3zM4 6h3v1h-3zM3 7h3v1h-3zM2 8h3v1h-3zM1 9h3v1h-3zM1 10h2v1h-2z',
  ts: 'M0 1h12v1h-12zM0 2h12v1h-12zM0 3h12v1h-12zM0 4h12v1h-12zM0 5h3v1h-3zM6 5h1v1h-1zM10 5h2v1h-2zM0 6h4v1h-4zM5 6h2v1h-2zM8 6h4v1h-4zM0 7h4v1h-4zM5 7h2v1h-2zM10 7h2v1h-2zM0 8h4v1h-4zM5 8h4v1h-4zM10 8h2v1h-2zM0 9h4v1h-4zM5 9h2v1h-2zM10 9h2v1h-2zM0 10h12v1h-12z',
  webhook:
    'M4 1h4v1h-4zM3 2h1v1h-1zM8 2h1v1h-1zM3 3h1v1h-1zM8 3h1v1h-1zM4 4h1v1h-1zM7 4h1v1h-1zM5 5h2v1h-2zM4 6h1v1h-1zM7 6h1v1h-1zM0 7h2v1h-2zM3 7h1v1h-1zM8 7h1v1h-1zM10 7h2v1h-2zM0 8h3v1h-3zM9 8h3v1h-3zM0 9h2v1h-2zM10 9h2v1h-2z',
} as const
/** Every name a sidebar entry may take: the design system's icons and the product logos. */
export type TreeIcon = keyof typeof treeIcons | keyof typeof logoIcons

/** Sections and subsections, by their label in the sidebar. */
export const groupIcons: Record<string, TreeIcon> = {
  'Get started': 'play',
  'Connect from code': 'code',
  SDK: 'tool',
  Concepts: 'cube',
  Guides: 'book',
  Showcases: 'bolt',
  Integrations: 'plug',
  Agents: 'agent',
  Frameworks: 'layers',
  Hosting: 'server',
  Reference: 'api',
  Internals: 'settings',
}
/** Pages, by route. A product's page shows that product's logo; every other page a design icon. */
export const pageIcons: Record<string, TreeIcon> = {
  index: 'home',
  'get-started/quickstart': 'bolt',
  'get-started/install': 'download',
  'get-started/nightly': 'branch',
  'get-started/agents': 'agent',
  'get-started/connect': 'signpost',
  'get-started/typescript': 'ts',
  'get-started/python': 'py',
  'get-started/rust': 'crab',
  'get-started/cli': 'terminal',
  'get-started/http': 'arrows',
  'concepts/sandboxes': 'box',
  'concepts/lifecycle': 'sync',
  'concepts/isolation': 'tiers',
  'concepts/templates': 'layers',
  'concepts/fleet': 'fleet',
  'concepts/security': 'shield',
  'guides/code-interpreter': 'code',
  'guides/browser-and-desktop': 'browser',
  'guides/virtual-machines': 'chip',
  'guides/templates-from-code': 'stamp',
  'guides/webhooks': 'webhook',
  'guides/databases': 'memory',
  showcases: 'files',
  'showcases/get-a-preview-from-git-push': 'branch',
  'showcases/get-your-own-agent': 'agent',
  'showcases/get-your-own-app-builder': 'tool',
  'showcases/get-your-own-postgres': 'memory',
  'showcases/get-your-own-linux': 'terminal',
  'showcases/get-your-own-mcp-url': 'plug',
  'showcases/get-your-own-sandbox': 'cube',
  'showcases/get-your-own-browser': 'browser',
  'showcases/rewind-and-fork-a-linux-machine': 'layers',
  'guides/docker-clients': 'container',
  'guides/add-machines': 'server-plus',
  'guides/operate': 'metrics',
  'integrations/claude': 'claude',
  'integrations/cursor': 'cursor',
  'integrations/vscode': 'vscode',
  'integrations/codex': 'openai',
  'integrations/chatgpt': 'openai',
  'integrations/mcp': 'plug',
  'integrations/github-actions': 'github',
  'integrations/rivet': 'rivet',
  'integrations/rivet-harness': 'rivet',
  'integrations/agentos': 'rivet',
  hosting: 'pin',
  'hosting/cloudflare': 'cloud',
  'hosting/railway': 'railway',
  'hosting/render': 'render',
  'hosting/fly': 'fly',
  'hosting/koyeb': 'koyeb',
  'hosting/coolify': 'coolify',
  'hosting/digitalocean': 'digitalocean',
  'hosting/own-machine': 'desktop',
  'hosting/server': 'key',
  'hosting/container': 'docker',
  sdk: 'checklist',
  'sdk/client': 'settings',
  'sdk/sandboxes': 'box',
  'sdk/commands': 'terminal',
  'sdk/files': 'files',
  'sdk/git': 'branch',
  'sdk/ports': 'globe',
  'sdk/snapshots': 'layers',
  'sdk/lifecycle': 'sync',
  'sdk/observe': 'metrics',
  'sdk/typescript': 'ts',
  'sdk/python': 'py',
  'sdk/rust': 'crab',
  'reference/cli': 'terminal',
  'reference/api': 'link',
  'reference/mcp': 'tool',
  'reference/templates': 'layers',
  'reference/tiers': 'tiers',
  'reference/capabilities': 'checklist',
  'reference/host-capabilities': 'cpu',
  'reference/architecture': 'diagram',
  'reference/threat-model': 'target',
  'reference/protocol': 'arrows',
  'reference/sandbox-agent': 'crab',
  'reference/process-tier': 'memory',
  'reference/bpf': 'filter',
  'reference/store-lease': 'hourglass',
  'reference/speed': 'gauge',
  'reference/edge': 'globe',
  decisions: 'scale',
  'upstream/open-orange': 'branch',
  reference: 'files',
}

type Item =
  | { label: string; link: string }
  | { label: string; items: Item[]; collapsed?: boolean }
/** The route a sidebar link names: `/get-started/quickstart/` is `get-started/quickstart`. */
export const linkRoute = (link: string) =>
  link.replace(/^\/|\/$/g, '') || 'index'

/** A page's icon: its own from the map, or its section's. */
export const pageIcon = (
  route: string,
  section?: TreeIcon,
  pages: Record<string, string> = pageIcons,
) => (pages[route] as TreeIcon | undefined) ?? section

/** Every group and every page the sidebar lists resolves to an icon of the design system's or a
 * product logo, no two entries under one section share a design icon (or its section's), and the
 * map names nothing the sidebar doesn't list. The failure names each entry. */
export function checkSidebarIcons(
  sidebar: Item[],
  map: { groups: Record<string, string>; pages: Record<string, string> } = {
    groups: groupIcons,
    pages: pageIcons,
  },
) {
  const problems: string[] = []
  const routes = new Set<string>()
  const labels = new Set<string>()
  const known = (icon: string | undefined) =>
    icon !== undefined &&
    (Object.hasOwn(treeIcons, icon) || Object.hasOwn(logoIcons, icon))
  const walk = (items: Item[], section?: TreeIcon) => {
    for (const item of items) {
      if ('items' in item) {
        labels.add(item.label)
        const icon = map.groups[item.label] as TreeIcon | undefined
        if (!known(icon)) problems.push(`section "${item.label}"`)
        walk(item.items, icon ?? section)
      } else {
        const route = linkRoute(item.link)
        routes.add(route)
        if (!known(pageIcon(route, section, map.pages)))
          problems.push(`page "${item.label}" (${item.link})`)
      }
    }
  }
  walk(sidebar)
  const repeats = (items: Item[], section?: TreeIcon) => {
    const seen = new Map<string, string>()
    if (section) seen.set(section, 'the section')
    for (const item of items) {
      const icon =
        'items' in item
          ? ((map.groups[item.label] as TreeIcon | undefined) ?? section)
          : pageIcon(linkRoute(item.link), section, map.pages)
      if ('items' in item) repeats(item.items, icon)
      if (!icon || !Object.hasOwn(treeIcons, icon)) continue
      const first = seen.get(icon)
      if (first) problems.push(`"${item.label}" repeats ${first}'s ${icon}`)
      else seen.set(icon, `"${item.label}"`)
    }
  }
  for (const item of sidebar)
    if ('items' in item)
      repeats(item.items, map.groups[item.label] as TreeIcon | undefined)
  for (const route of Object.keys(map.pages))
    if (!routes.has(route))
      problems.push(`mapped page ${route} is not in the sidebar`)
  for (const label of Object.keys(map.groups))
    if (!labels.has(label))
      problems.push(`mapped section "${label}" is not in the sidebar`)
  if (problems.length) throw new Error(`Sidebar icons: ${problems.join(', ')}`)
}

/** An icon or a logo as inline SVG, drawn in the current colour like every other icon: a design
 * icon on its 12-pixel grid, a logo as its official vector mark at the same size. */
export const treeIcon = (name: TreeIcon) => {
  if (Object.hasOwn(logoIcons, name)) {
    const { viewBox, paths } = logoIcons[name as keyof typeof logoIcons]
    const drawn = paths
      .map(
        ({ d, evenodd }) =>
          `<path fill="currentColor"${evenodd ? ' fill-rule="evenodd"' : ''} d="${d}"/>`,
      )
      .join('')
    return `<svg class="hb-icon" width="12" height="12" viewBox="${viewBox}" aria-hidden="true">${drawn}</svg>`
  }
  return `<svg class="hb-icon" width="12" height="12" viewBox="0 0 12 12" shape-rendering="crispEdges" aria-hidden="true"><path fill="currentColor" d="${treeIcons[name as keyof typeof treeIcons]}"/></svg>`
}
