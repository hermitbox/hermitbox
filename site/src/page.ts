// SPDX-License-Identifier: AGPL-3.0-only
/** What the docs chrome needs to know about the page it draws: its id, whether it is an install
 * page (the agent panel goes under its title), whether it has the rail, and where it sits in the
 * tree. Not for the page's words, which are the canonical Markdown's. */
import type { StarlightRouteData } from '@astrojs/starlight/route-data'

export type SidebarEntry = StarlightRouteData['sidebar'][number]
type Group = Extract<SidebarEntry, { type: 'group' }>

/** The page's id, with the introduction at `/` named `index` as tools/settings.ts names it. */
export const pageId = (route: StarlightRouteData) => route.id || 'index'
/** The pages a newcomer installs from: the introduction and the two install pages. */
const installPages = new Set([
  'index',
  'get-started/quickstart',
  'get-started/install',
])
export const isInstallPage = (route: StarlightRouteData) =>
  installPages.has(pageId(route))
/** The docs home is the one page without the rail, as the design system's docs home has none. */
export const isHome = (route: StarlightRouteData) => pageId(route) === 'index'
export const hasRail = (route: StarlightRouteData) =>
  Boolean(route.toc) && !isHome(route)

export const hasCurrent = (group: Group): boolean =>
  group.entries.some((entry) =>
    entry.type === 'link' ? entry.isCurrent : hasCurrent(entry),
  )
/** The groups that lead to the current page, outermost first. */
export function trail(entries: SidebarEntry[]): string[] {
  for (const entry of entries) {
    if (entry.type === 'link') {
      if (entry.isCurrent) return []
      continue
    }
    if (hasCurrent(entry)) return [entry.label, ...trail(entry.entries)]
  }
  return []
}
/** Reading time at 200 words a minute, rounded up. */
export const readingMinutes = (body: string | undefined) =>
  Math.max(1, Math.ceil((body ?? '').split(/\s+/).filter(Boolean).length / 200))
