// SPDX-License-Identifier: AGPL-3.0-only
/** Drives the docs "on this page" depth gauge (`.hb-depth`): measures each heading's depth from
 * the page title (1 m per 48 px), keeps the labels current across font loads and layout resizes
 * without jittering during scroll, marks the active heading, moves the running crab along the
 * track, keeps the active entry visible inside a scrollable track, and returns to the top of the
 * page on `#_top` / "back to the surface". Replaces `Hermitbox.depth` from the vendored design
 * system, which matched the footer's `#_top` link as the last section, never refreshed depths on
 * resize and ignored track scrolling. Not for rendering markup (`TableOfContents.astro`). */

/** Vertical page pixels per displayed metre, matching the design system's depth scale. */
const METRE_PX = 48
/** Vertical centre of `.hb-depth li a::before` (top: 13px, height: 1px) relative to the link. */
const TICK_CENTER_Y = 13.5
/** Fallback height of `.hb-depth__crab` before layout metrics are available. */
const CRAB_FALLBACK_HEIGHT = 14
/** Breathing room kept above/below the active entry when scrolling a tall depth track. */
const TRACK_REVEAL_PAD = 16
/** Fallback height of `.hb-dhead` (`--dx-head: 56px`). */
const HEADER_FALLBACK_HEIGHT = 56
/** Margin below the sticky header where a heading counts as current while scrolling. */
const SPY_EXTRA_OFFSET = 32
const TOP_SLOP_PX = 1
const BOTTOM_SLOP_PX = 2

export type DepthHandle = {
  destroy(): void
}

export function mountDepth(nav: Element): DepthHandle {
  const links = [...nav.querySelectorAll<HTMLAnchorElement>('ol a[href^="#"]')]
  const footLinks = [
    ...nav.querySelectorAll<HTMLAnchorElement>('.hb-depth__foot a'),
  ]
  const topLinks = [...nav.querySelectorAll<HTMLAnchorElement>('[data-hb-top]')]
  const crab = nav.querySelector<HTMLElement>('.hb-depth__crab')
  const track =
    nav.querySelector<HTMLElement>('.hb-depth__track') ?? (nav as HTMLElement)
  const heads = links.map((link) => {
    const href = link.getAttribute('href') ?? ''
    try {
      return document.getElementById(decodeURIComponent(href.slice(1)))
    } catch {
      return document.getElementById(href.slice(1))
    }
  })

  let currentIndex = 0
  let pinned: number | null = null
  let pinnedScrollY: number | null = null
  let layoutFrame = 0
  let pinFrame = 0
  let initFrame = 0
  let destroyed = false

  const visible = () => nav.getClientRects().length > 0

  /** Recomputes depth labels from heading distances relative to the first heading (`#_top`). */
  const measure = () => {
    if (!visible()) return
    const first = heads.find(Boolean)
    const top0 = first ? first.getBoundingClientRect().top : 0
    links.forEach((link, index) => {
      const label = link.querySelector<HTMLElement>('.d')
      const head = heads[index]
      if (!label || !head) return
      const metres = Math.max(
        0,
        Math.round((head.getBoundingClientRect().top - top0) / METRE_PX),
      )
      const text = `${metres} m`
      if (label.textContent !== text) label.textContent = text
    })
  }

  /** Aligns the crab with the active entry's tick mark and reveals it inside a scrollable track. */
  const positionCrab = (index: number, reveal: boolean) => {
    if (!visible()) return
    const link = links[index]
    if (!link) return
    const linkRect = link.getBoundingClientRect()
    const trackRect = track.getBoundingClientRect()
    const itemTop = linkRect.top - trackRect.top + track.scrollTop
    if (crab) {
      const crabHeight =
        crab.getBoundingClientRect().height || CRAB_FALLBACK_HEIGHT
      const y = Math.round(itemTop + TICK_CENTER_Y - crabHeight / 2)
      crab.style.transform = `translateY(${y}px)`
    }
    if (reveal && track.scrollHeight > track.clientHeight + 1) {
      const itemBottom = itemTop + linkRect.height
      if (itemTop < track.scrollTop + TRACK_REVEAL_PAD) {
        track.scrollTop = Math.max(0, itemTop - TRACK_REVEAL_PAD)
      } else if (
        itemBottom >
        track.scrollTop + track.clientHeight - TRACK_REVEAL_PAD
      ) {
        track.scrollTop = itemBottom - track.clientHeight + TRACK_REVEAL_PAD
      }
    }
  }

  const mark = (index: number, reveal = true) => {
    if (!links.length) return
    const clamped = Math.max(0, Math.min(links.length - 1, index))
    currentIndex = clamped
    links.forEach((link, i) => {
      if (i === clamped) link.setAttribute('aria-current', 'true')
      else link.removeAttribute('aria-current')
    })
    for (const link of footLinks) link.removeAttribute('aria-current')
    positionCrab(clamped, reveal)
  }

  const spy = (reveal = true) => {
    if (!links.length) return
    const headerBottom =
      document.querySelector('.hb-dhead')?.getBoundingClientRect().bottom ??
      HEADER_FALLBACK_HEIGHT
    const offset =
      Math.max(HEADER_FALLBACK_HEIGHT, headerBottom) + SPY_EXTRA_OFFSET
    const scrollHeight = document.documentElement.scrollHeight
    const scrollable = scrollHeight > window.innerHeight + BOTTOM_SLOP_PX

    let next = 0
    if (window.scrollY <= TOP_SLOP_PX) {
      next = 0
    } else if (
      scrollable &&
      window.innerHeight + window.scrollY >= scrollHeight - BOTTOM_SLOP_PX
    ) {
      next = links.length - 1
    } else {
      heads.forEach((head, i) => {
        if (head && head.getBoundingClientRect().top <= offset) next = i
      })
    }
    mark(next, reveal)
  }

  const scrollToSurface = (event: MouseEvent) => {
    event.preventDefault()
    pinned = null
    pinnedScrollY = null
    window.scrollTo({ top: 0, behavior: 'auto' })
    if (location.hash) {
      history.replaceState(null, '', `${location.pathname}${location.search}`)
    }
    track.scrollTop = 0
    mark(0, false)
    if (event.detail === 0) {
      const top = document.getElementById('_top')
      if (top) {
        if (!top.hasAttribute('tabindex')) top.setAttribute('tabindex', '-1')
        top.focus({ preventScroll: true })
      }
    }
  }

  const onScroll = () => {
    if (pinned !== null) {
      if (pinnedScrollY === null) {
        pinnedScrollY = window.scrollY
        mark(pinned, true)
        return
      }
      if (Math.abs(window.scrollY - pinnedScrollY) <= BOTTOM_SLOP_PX) {
        mark(pinned, false)
        return
      }
      pinned = null
      pinnedScrollY = null
    }
    spy(true)
  }

  const clearPin = () => {
    pinned = null
    pinnedScrollY = null
  }

  const scheduleLayout = () => {
    if (destroyed || layoutFrame) return
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0
      if (destroyed) return
      measure()
      if (pinned !== null) mark(pinned, false)
      else spy(false)
    })
  }

  const onHashChange = () => {
    clearPin()
    scheduleLayout()
  }

  const linkHandlers = links.map((link, index) => {
    const handler = (event: MouseEvent) => {
      if (link.getAttribute('href') === '#_top') {
        scrollToSurface(event)
        return
      }
      pinned = index
      pinnedScrollY = null
      mark(index, true)
      cancelAnimationFrame(pinFrame)
      pinFrame = requestAnimationFrame(() => {
        pinFrame = 0
        if (!destroyed && pinned === index) pinnedScrollY = window.scrollY
      })
    }
    link.addEventListener('click', handler)
    return handler
  })

  for (const link of topLinks) link.addEventListener('click', scrollToSurface)
  addEventListener('scroll', onScroll, { passive: true })
  addEventListener('resize', scheduleLayout, { passive: true })
  addEventListener('wheel', clearPin, { passive: true })
  addEventListener('touchmove', clearPin, { passive: true })
  addEventListener('hashchange', onHashChange)

  const main = document.querySelector('.hb-dmain')
  const observer =
    main && typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(scheduleLayout)
      : null
  if (main && observer) observer.observe(main)

  measure()
  spy(false)
  initFrame = requestAnimationFrame(() => {
    initFrame = 0
    if (destroyed) return
    measure()
    spy(false)
  })
  document.fonts?.ready.then(() => {
    if (destroyed) return
    measure()
    positionCrab(currentIndex, false)
  })

  return {
    destroy() {
      destroyed = true
      cancelAnimationFrame(layoutFrame)
      cancelAnimationFrame(pinFrame)
      cancelAnimationFrame(initFrame)
      observer?.disconnect()
      removeEventListener('scroll', onScroll)
      removeEventListener('resize', scheduleLayout)
      removeEventListener('wheel', clearPin)
      removeEventListener('touchmove', clearPin)
      removeEventListener('hashchange', onHashChange)
      links.forEach((link, index) => {
        const handler = linkHandlers[index]
        if (handler) link.removeEventListener('click', handler)
      })
      for (const link of topLinks)
        link.removeEventListener('click', scrollToSurface)
    },
  }
}
