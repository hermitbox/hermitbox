// SPDX-License-Identifier: AGPL-3.0-only
/** Real-browser check of the built docs site (`site/dist/`): serves the static build over local
 * HTTP and exercises the "on this page" depth gauge, scroll-spy, heading jumps, sticky/scroll
 * bounds, Markdown twin links, keyboard/ARIA accessibility, client-router swaps, Mermaid diagrams and phone->desktop
 * resizing in headless Chromium through `playwright-core`. Not for static HTML parsing (`html.ts`). */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { StatusCodes } from 'http-status-codes'
import { type Browser, chromium, type Page } from 'playwright-core'
import { base } from './settings.ts'
import { site } from './sources.ts'

const METRE_PX = 48
const TICK_CENTER_Y = 13.5
const CRAB_FALLBACK_HEIGHT = 14
const DESKTOP = { width: 1440, height: 900 }
const NARROW_DESKTOP = { width: 1200, height: 760 }
const TALL_DESKTOP = { width: 1440, height: 1800 }
const PHONE = { width: 390, height: 844 }

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Site browser check failed: ${message}`)
}

function findChrome(): string {
  for (const key of [
    'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH',
    'CHROME_PATH',
    'CHROME_BIN',
  ]) {
    const value = process.env[key]
    if (value && existsSync(value)) return value
  }
  for (const name of [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
  ]) {
    const found = Bun.which(name)
    if (found) return found
  }
  const caches = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    '/opt/ms-playwright',
    join(homedir(), '.cache/ms-playwright'),
  ].filter((dir): dir is string => Boolean(dir && existsSync(dir)))
  for (const cache of caches) {
    const entries = readdirSync(cache).sort().reverse()
    for (const entry of entries) {
      for (const rel of [
        'chrome-linux/chrome',
        'chrome-linux64/chrome',
        'chrome-linux/headless_shell',
        'chrome-linux64/headless_shell',
      ]) {
        const candidate = join(cache, entry, rel)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  throw new Error(
    'No Chromium/Chrome binary found for site browser check (set CHROME_PATH or install google-chrome/chromium)',
  )
}

function startStaticServer(rootDir: string) {
  const root = resolve(rootDir)
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/favicon.ico') {
        // Chrome requests /favicon.ico automatically when opening a raw text/markdown document.
        return new Response(null, { status: StatusCodes.NO_CONTENT })
      }
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '')
      if (!rel || rel.endsWith('/')) rel += 'index.html'
      const full = resolve(root, rel)
      if (!full.startsWith(`${root}/`) && full !== root) {
        return new Response('Forbidden', { status: StatusCodes.FORBIDDEN })
      }
      if (!existsSync(full) || !statSync(full).isFile()) {
        return new Response('Not found', { status: StatusCodes.NOT_FOUND })
      }
      const file = Bun.file(full)
      const headers = new Headers()
      if (full.endsWith('.md')) {
        headers.set('content-type', 'text/markdown; charset=utf-8')
      } else if (file.type) {
        headers.set('content-type', file.type)
      }
      return new Response(file, { headers })
    },
  })
  return {
    origin: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  }
}

function trackErrors(page: Page): string[] {
  const errors: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`)
  })
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
  page.on('response', (response) => {
    if (response.status() >= StatusCodes.BAD_REQUEST) {
      errors.push(`http ${response.status()}: ${response.url()}`)
    }
  })
  return errors
}

async function waitFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}

async function readDepthState(page: Page) {
  return page.evaluate(
    ({ metrePx, tickCenterY, crabFallback }) => {
      const nav = document.querySelector<HTMLElement>('nav.hb-depth')
      const head = document.querySelector<HTMLElement>('.hb-dhead')
      const floor = document.querySelector<HTMLElement>('.hb-dfloor')
      if (!nav) return null
      const track = nav.querySelector<HTMLElement>('.hb-depth__track') ?? nav
      const crab = nav.querySelector<HTMLElement>('.hb-depth__crab')
      const olLinks = [
        ...nav.querySelectorAll<HTMLAnchorElement>('ol a[href^="#"]'),
      ]
      const footLinks = [
        ...nav.querySelectorAll<HTMLAnchorElement>('.hb-depth__foot a'),
      ]
      const heads = olLinks.map((a) => {
        const id = decodeURIComponent((a.getAttribute('href') ?? '').slice(1))
        return document.getElementById(id)
      })
      const first = heads.find(Boolean)
      const top0 = first ? first.getBoundingClientRect().top : 0
      const shown = olLinks.map((a) => a.querySelector('.d')?.textContent ?? '')
      const expected = heads.map((h) =>
        h
          ? `${Math.max(0, Math.round((h.getBoundingClientRect().top - top0) / metrePx))} m`
          : '',
      )
      const activeOl = olLinks
        .map((a, i) =>
          a.getAttribute('aria-current') === 'true'
            ? { index: i, href: a.getAttribute('href') }
            : null,
        )
        .filter((item): item is { index: number; href: string | null } =>
          Boolean(item),
        )
      const activeFoot = footLinks
        .filter((a) => a.hasAttribute('aria-current'))
        .map((a) => a.getAttribute('href'))
      const navRect = nav.getBoundingClientRect()
      const headRect = head?.getBoundingClientRect()
      const floorRect = floor?.getBoundingClientRect()
      let crabDelta: number | null = null
      if (crab && activeOl.length === 1) {
        const activeLink = olLinks[activeOl[0]!.index]
        if (activeLink) {
          const linkRect = activeLink.getBoundingClientRect()
          const trackRect = track.getBoundingClientRect()
          const crabHeight = crab.getBoundingClientRect().height || crabFallback
          const expectedY = Math.round(
            linkRect.top -
              trackRect.top +
              track.scrollTop +
              tickCenterY -
              crabHeight / 2,
          )
          const match = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(
            crab.style.transform,
          )
          const actualY = match ? Number(match[1]) : Number.NaN
          crabDelta = Math.abs(actualY - expectedY)
        }
      }
      const landmarks = [
        ...document.querySelectorAll('[aria-label="On this page"]'),
      ].map((el) => el.tagName)
      const hiddenDepthLabels = olLinks.every(
        (a) => a.querySelector('.d')?.getAttribute('aria-hidden') === 'true',
      )
      const hiddenArrow =
        nav
          .querySelector('[data-hb-top] span[aria-hidden="true"]')
          ?.textContent?.trim() === '↑'
      return {
        scrollY: Math.round(window.scrollY),
        scrollHeight: document.documentElement.scrollHeight,
        innerHeight: window.innerHeight,
        shown,
        expected,
        activeOl,
        activeFoot,
        navTop: Math.round(navRect.top),
        navBottom: Math.round(navRect.bottom),
        headBottom: headRect ? Math.round(headRect.bottom) : 0,
        floorTop: floorRect ? Math.round(floorRect.top) : null,
        crabDelta,
        landmarks,
        hiddenDepthLabels,
        hiddenArrow,
        trackScrollable: track.scrollHeight > track.clientHeight + 1,
      }
    },
    {
      metrePx: METRE_PX,
      tickCenterY: TICK_CENTER_Y,
      crabFallback: CRAB_FALLBACK_HEIGHT,
    },
  )
}

async function checkDesktopPage(
  browser: Browser,
  origin: string,
  route: string,
  options: {
    checkResize?: boolean
    checkKeyboard?: boolean
    checkTallTrack?: boolean
  } = {},
) {
  const context = await browser.newContext({ viewport: DESKTOP })
  const page = await context.newPage()
  const errors = trackErrors(page)
  const url = `${origin}${base}${route}`
  try {
    await page.goto(url, { waitUntil: 'networkidle' })
    await waitFrames(page)

    const initial = await readDepthState(page)
    assert(initial, `${route}: expected nav.hb-depth`)
    assert(
      initial.landmarks.length === 1 && initial.landmarks[0] === 'NAV',
      `${route}: expected one NAV landmark "On this page", got ${JSON.stringify(initial.landmarks)}`,
    )
    assert(initial.hiddenDepthLabels, `${route}: .d spans must be aria-hidden`)
    assert(
      initial.hiddenArrow,
      `${route}: arrow in back-to-surface must be aria-hidden`,
    )
    assert(
      initial.shown[0] === '0 m',
      `${route}: first depth must be 0 m, got ${initial.shown[0]}`,
    )
    assert(
      JSON.stringify(initial.shown) === JSON.stringify(initial.expected),
      `${route}: initial depths ${JSON.stringify(initial.shown)} !== expected ${JSON.stringify(initial.expected)}`,
    )
    const values = initial.shown.map((s) => Number.parseInt(s, 10))
    for (let i = 1; i < values.length; i++) {
      assert(
        values[i]! >= values[i - 1]!,
        `${route}: depths must be non-decreasing (${initial.shown.join(', ')})`,
      )
    }
    assert(
      initial.activeOl.length === 1 && initial.activeOl[0]?.index === 0,
      `${route}: expected #_top active at scrollY=0, got ${JSON.stringify(initial.activeOl)}`,
    )
    assert(
      initial.activeFoot.length === 0,
      `${route}: footer links must never have aria-current`,
    )
    assert(
      initial.crabDelta !== null && initial.crabDelta <= 2,
      `${route}: crab misaligned at top (delta=${initial.crabDelta})`,
    )
    assert(
      initial.navTop >= initial.headBottom &&
        initial.navBottom <= initial.innerHeight,
      `${route}: nav overflows viewport at top (${initial.navTop}..${initial.navBottom}, head=${initial.headBottom}, vh=${initial.innerHeight})`,
    )
    if (options.checkTallTrack) {
      assert(
        initial.trackScrollable,
        `${route}: expected tall TOC track to scroll internally`,
      )
    }

    // Scroll through middle and very bottom: verify spy, stability, sticky bounds and sea floor clearance.
    for (const frac of [0.35, 0.7, 1]) {
      await page.evaluate((f) => {
        const max = Math.max(
          0,
          document.documentElement.scrollHeight - window.innerHeight,
        )
        window.scrollTo(0, Math.round(max * f))
      }, frac)
      await waitFrames(page)
      const state = await readDepthState(page)
      assert(state, `${route}: nav missing after scroll`)
      assert(
        JSON.stringify(state.shown) === JSON.stringify(initial.shown),
        `${route}: depth labels drifted during scroll at frac=${frac}`,
      )
      assert(
        state.activeFoot.length === 0,
        `${route}: footer link marked current at frac=${frac}`,
      )
      assert(
        state.activeOl.length === 1,
        `${route}: expected exactly one active TOC link at frac=${frac}`,
      )
      if (frac === 1 && state.scrollHeight > state.innerHeight + 2) {
        assert(
          state.activeOl[0]?.index === state.shown.length - 1,
          `${route}: expected last heading active at bottom, got ${JSON.stringify(state.activeOl)}`,
        )
      }
      assert(
        state.crabDelta !== null && state.crabDelta <= 2,
        `${route}: crab misaligned at frac=${frac} (delta=${state.crabDelta})`,
      )
      assert(
        state.navTop >= state.headBottom &&
          state.navBottom <= state.innerHeight,
        `${route}: nav cut off at frac=${frac} (${state.navTop}..${state.navBottom}, head=${state.headBottom}, vh=${state.innerHeight})`,
      )
      if (state.floorTop !== null) {
        assert(
          state.navBottom <= state.floorTop,
          `${route}: nav overlaps sea floor at frac=${frac} (navBottom=${state.navBottom}, floorTop=${state.floorTop})`,
        )
      }
    }

    // Back to the surface must reach scrollY=0 even if clicked twice.
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.evaluate(() =>
        window.scrollTo(0, document.documentElement.scrollHeight),
      )
      await waitFrames(page)
      await page.locator('nav.hb-depth [data-hb-top]').click()
      await waitFrames(page)
      const topState = await readDepthState(page)
      assert(
        topState && topState.scrollY === 0,
        `${route}: back-to-surface attempt ${attempt + 1} left scrollY=${topState?.scrollY}`,
      )
      assert(
        topState.activeOl.length === 1 && topState.activeOl[0]?.index === 0,
        `${route}: back-to-surface did not mark Overview active`,
      )
    }

    // Clicking heading links (including the last heading on tall TOCs) must not hide heading under top bar.
    const hrefs = await page
      .locator('nav.hb-depth ol a[href^="#"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('href') ?? ''))
    const sample =
      hrefs.length > 3
        ? [hrefs[1]!, hrefs[Math.floor(hrefs.length / 2)]!, hrefs.at(-1)!]
        : hrefs.slice(1)
    for (const href of [...new Set(sample)]) {
      const link = page.locator(`nav.hb-depth ol a[href="${href}"]`).first()
      await link.scrollIntoViewIfNeeded()
      await link.click()
      await waitFrames(page)
      const check = await page.evaluate((targetHref) => {
        const id = decodeURIComponent(targetHref.slice(1))
        const target = document.getElementById(id)
        const head = document.querySelector('.hb-dhead')
        const active = document
          .querySelector('nav.hb-depth ol a[aria-current="true"]')
          ?.getAttribute('href')
        return {
          top: target ? Math.round(target.getBoundingClientRect().top) : null,
          headBottom: head
            ? Math.round(head.getBoundingClientRect().bottom)
            : 0,
          active,
        }
      }, href)
      assert(
        check.top !== null && check.top >= check.headBottom,
        `${route}: clicking ${href} left heading under top bar (top=${check.top}, headBottom=${check.headBottom})`,
      )
      assert(
        check.active === href,
        `${route}: clicking ${href} marked ${check.active} instead`,
      )
    }

    // Keyboard activation of a heading link and "back to the surface".
    if (options.checkKeyboard && hrefs.length > 2) {
      const secondHref = hrefs[1]!
      await page.locator(`nav.hb-depth ol a[href="${secondHref}"]`).focus()
      await page.keyboard.press('Enter')
      await waitFrames(page)
      const afterKeyJump = await page.evaluate((targetHref) => {
        const target = document.getElementById(
          decodeURIComponent(targetHref.slice(1)),
        )
        const head = document.querySelector('.hb-dhead')
        return {
          top: target ? Math.round(target.getBoundingClientRect().top) : null,
          headBottom: head
            ? Math.round(head.getBoundingClientRect().bottom)
            : 0,
        }
      }, secondHref)
      assert(
        afterKeyJump.top !== null &&
          afterKeyJump.top >= afterKeyJump.headBottom,
        `${route}: keyboard Enter on ${secondHref} hid heading under header`,
      )

      await page.locator('nav.hb-depth [data-hb-top]').focus()
      await page.keyboard.press('Enter')
      await waitFrames(page)
      const afterKeyTop = await page.evaluate(() => ({
        scrollY: Math.round(window.scrollY),
        focusedId: document.activeElement?.id ?? '',
      }))
      assert(
        afterKeyTop.scrollY === 0 && afterKeyTop.focusedId === '_top',
        `${route}: keyboard Enter on back-to-surface expected scrollY=0 and focus=#_top, got ${JSON.stringify(afterKeyTop)}`,
      )
    }

    // Resizing desktop viewport must refresh depth labels to match the new layout.
    if (options.checkResize) {
      await page.setViewportSize(NARROW_DESKTOP)
      await waitFrames(page)
      const resized = await readDepthState(page)
      assert(
        resized &&
          JSON.stringify(resized.shown) === JSON.stringify(resized.expected),
        `${route}: stale depths after resize ${JSON.stringify(resized?.shown)} !== ${JSON.stringify(resized?.expected)}`,
      )
      await page.setViewportSize(DESKTOP)
      await waitFrames(page)
    }

    // "this page as markdown" opens the right .md file directly without ClientRouter fetch.
    const pageTitle = ((await page.locator('#_top').textContent()) ?? '').trim()
    assert(pageTitle.length > 0, `${route}: missing #_top heading text`)
    const mdLink = page.locator('nav.hb-depth .hb-depth__foot a').first()
    const rawHref = await mdLink.getAttribute('href')
    assert(rawHref, `${route}: missing markdown link href`)
    assert(
      rawHref.endsWith('.md'),
      `${route}: unexpected markdown href ${rawHref}`,
    )
    const mdHref = rawHref
    const mdRequests: string[] = []
    const onRequest = (req: { url(): string; resourceType(): string }) => {
      if (req.url().endsWith(mdHref)) mdRequests.push(req.resourceType())
    }
    page.on('request', onRequest)
    const [response] = await Promise.all([
      page.waitForResponse((res) => res.url().endsWith(mdHref)),
      mdLink.click(),
    ])
    await page.waitForLoadState('domcontentloaded')
    page.off('request', onRequest)
    assert(
      response.status() === StatusCodes.OK,
      `${route}: markdown link returned ${response.status()}`,
    )
    assert(
      !mdRequests.includes('fetch'),
      `${route}: markdown link was intercepted by ClientRouter fetch (${mdRequests.join(', ')})`,
    )
    const body = (await page.locator('body').textContent()) ?? ''
    assert(
      body.startsWith(`# ${pageTitle}`),
      `${route}: markdown body started with ${JSON.stringify(body.slice(0, 60))}, expected "# ${pageTitle}"`,
    )

    assert(
      errors.length === 0,
      `${route}: browser errors: ${errors.join('; ')}`,
    )
  } finally {
    await context.close()
  }
}

async function checkShortPageTallViewport(browser: Browser, origin: string) {
  const context = await browser.newContext({ viewport: TALL_DESKTOP })
  const page = await context.newPage()
  const errors = trackErrors(page)
  try {
    await page.goto(`${origin}${base}integrations/chatgpt/`, {
      waitUntil: 'networkidle',
    })
    await waitFrames(page)
    const state = await readDepthState(page)
    assert(state, 'short tall-viewport: missing nav.hb-depth')
    assert(
      state.scrollY === 0 &&
        state.activeOl.length === 1 &&
        state.activeOl[0]?.index === 0,
      `short page fitting in viewport must mark Overview at scrollY=0, got ${JSON.stringify(state.activeOl)}`,
    )
    assert(
      state.activeFoot.length === 0,
      'short page fitting in viewport marked footer link active',
    )
    assert(errors.length === 0, `tall viewport errors: ${errors.join('; ')}`)
  } finally {
    await context.close()
  }
}

async function checkClientRouterSwap(browser: Browser, origin: string) {
  const context = await browser.newContext({ viewport: DESKTOP })
  const page = await context.newPage()
  const errors = trackErrors(page)
  try {
    await page.goto(`${origin}${base}get-started/quickstart/`, {
      waitUntil: 'networkidle',
    })
    await waitFrames(page)
    await page.locator('.hb-tree a[href$="/concepts/sandboxes/"]').click()
    await page.waitForURL('**/concepts/sandboxes/')
    await waitFrames(page)

    const initial = await readDepthState(page)
    assert(initial, 'client swap: missing nav.hb-depth on target page')
    assert(
      JSON.stringify(initial.shown) === JSON.stringify(initial.expected),
      'client swap: depths mismatch after page swap',
    )
    assert(
      initial.activeOl.length === 1 && initial.activeOl[0]?.index === 0,
      'client swap: expected Overview active after page swap',
    )
    await page.evaluate(() =>
      window.scrollTo(0, document.documentElement.scrollHeight),
    )
    await waitFrames(page)
    const bottom = await readDepthState(page)
    assert(
      bottom &&
        bottom.activeFoot.length === 0 &&
        bottom.activeOl[0]?.index === bottom.shown.length - 1,
      `client swap: scroll-spy broken on swapped page (${JSON.stringify(bottom?.activeOl)})`,
    )
    assert(errors.length === 0, `client swap errors: ${errors.join('; ')}`)
  } finally {
    await context.close()
  }
}

async function checkPhoneAndResize(browser: Browser, origin: string) {
  const context = await browser.newContext({ viewport: PHONE })
  const page = await context.newPage()
  const errors = trackErrors(page)
  try {
    await page.goto(
      `${origin}${base}get-started/quickstart/#your-first-sandbox`,
      {
        waitUntil: 'networkidle',
      },
    )
    await waitFrames(page)
    const phone = await page.evaluate(() => {
      const rail = document.querySelector('.hb-drail')
      const head = document.querySelector('.hb-dhead')
      const target = document.getElementById('your-first-sandbox')
      return {
        railDisplay: rail ? getComputedStyle(rail).display : null,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        headBottom: head ? Math.round(head.getBoundingClientRect().bottom) : 0,
        targetTop: target
          ? Math.round(target.getBoundingClientRect().top)
          : null,
      }
    })
    assert(
      phone.railDisplay === 'none',
      `phone: expected .hb-drail hidden, got ${phone.railDisplay}`,
    )
    assert(
      phone.scrollWidth <= phone.innerWidth,
      `phone: horizontal overflow (${phone.scrollWidth} > ${phone.innerWidth})`,
    )
    assert(
      phone.targetTop !== null &&
        phone.targetTop >= phone.headBottom &&
        phone.targetTop <= phone.headBottom + 40,
      `phone: heading #your-first-sandbox misplaced (top=${phone.targetTop}, headBottom=${phone.headBottom})`,
    )

    // Widening from phone to desktop must populate accurate desktop depth labels and crab position.
    await page.setViewportSize(DESKTOP)
    await waitFrames(page)
    const desktop = await readDepthState(page)
    assert(desktop, 'phone->desktop: missing nav.hb-depth')
    assert(
      JSON.stringify(desktop.shown) === JSON.stringify(desktop.expected),
      `phone->desktop: stale depths ${JSON.stringify(desktop.shown)} !== ${JSON.stringify(desktop.expected)}`,
    )
    assert(
      desktop.crabDelta !== null && desktop.crabDelta <= 2,
      `phone->desktop: crab misaligned (delta=${desktop.crabDelta})`,
    )

    // Phone markdown link in .hb-dmeta opens the right file.
    await page.setViewportSize(PHONE)
    await page.goto(`${origin}${base}integrations/chatgpt/`, {
      waitUntil: 'networkidle',
    })
    const metaMd = page.locator('.hb-dmeta a[href$=".md"]')
    const href = await metaMd.getAttribute('href')
    assert(href, 'phone: missing .hb-dmeta markdown link')
    const [response] = await Promise.all([
      page.waitForResponse((res) => res.url().endsWith(href)),
      metaMd.click(),
    ])
    await page.waitForLoadState('domcontentloaded')
    assert(
      response.status() === StatusCodes.OK,
      `phone: markdown link returned ${response.status()}`,
    )
    assert(
      ((await page.locator('body').textContent()) ?? '').startsWith(
        '# ChatGPT support',
      ),
      'phone: unexpected markdown content',
    )
    assert(errors.length === 0, `phone errors: ${errors.join('; ')}`)
  } finally {
    await context.close()
  }
}

/** Every built page fits a 320px phone and a 768px tablet with no sideways scroll, and at 1280px no
 * title leaves its last word alone on a line. */
async function checkEveryPageFits(browser: Browser, origin: string) {
  const root = join(site, 'dist', base)
  const routes = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('index.html'))
    .map((file) => file.replace(/index\.html$/, ''))
    .sort()
  const failures: string[] = []
  for (const width of [320, 768, 1280]) {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
    })
    const page = await context.newPage()
    try {
      for (const route of routes) {
        await page.goto(`${origin}${base}${route}`, { waitUntil: 'load' })
        await page.evaluate(() => document.fonts.ready)
        const fit = await page.evaluate(() => {
          // The last word's line against the line of the word before it.
          const title = document.querySelector('h1')
          const walker = document.createTreeWalker(
            title ?? document.body,
            NodeFilter.SHOW_TEXT,
          )
          const words: Array<{ node: Node; start: number; end: number }> = []
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            for (const match of (node.textContent ?? '').matchAll(/\S+/g)) {
              const start = match.index ?? 0
              words.push({ node, start, end: start + match[0].length })
            }
          }
          const top = (word: (typeof words)[number] | undefined) => {
            if (!word) return 0
            const range = document.createRange()
            range.setStart(word.node, word.start)
            range.setEnd(word.node, word.end)
            return Math.round(range.getBoundingClientRect().top)
          }
          const lone =
            title !== null &&
            words.length > 2 &&
            top(words.at(-1)) > top(words.at(-2))
          return {
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            lone: lone ? (title?.textContent ?? '').trim() : '',
          }
        })
        if (fit.scrollWidth > fit.innerWidth) {
          failures.push(
            `${route || '/'} at ${width}px scrolls sideways (${fit.scrollWidth}px)`,
          )
        }
        if (width === 1280 && fit.lone) {
          failures.push(`${route || '/'}: title "${fit.lone}" ends on one word`)
        }
      }
    } finally {
      await context.close()
    }
  }
  assert(failures.length === 0, failures.join('; '))
}

/** A Mermaid block is drawn as an SVG in the page, its source frame hidden, in the design
 * system's tokens: the boxes take `--surface` in the dark theme, and again in the light one after
 * the theme switch, without being drawn again. */
async function checkDiagram(browser: Browser, origin: string) {
  const context = await browser.newContext({ viewport: DESKTOP })
  const page = await context.newPage()
  const errors = trackErrors(page)
  try {
    await page.goto(`${origin}${base}reference/architecture/`, {
      waitUntil: 'load',
    })
    const drawing = page.locator('.hb-diagram .hb-diagram__svg svg')
    await drawing.waitFor({ timeout: 20_000 })
    const read = () =>
      page.evaluate(() => {
        const box = document.querySelector('.hb-diagram__svg .node rect')
        const root = getComputedStyle(document.documentElement)
        return {
          fill: box ? getComputedStyle(box).fill : '',
          surface: root.getPropertyValue('--surface').trim(),
          frame: document.querySelector<HTMLElement>('.hb-diagram .hb-frame')
            ?.hidden,
          labels: document.querySelector('.hb-diagram__svg')?.textContent,
        }
      })
    const hex = (value: string) =>
      `#${(value.match(/\d+/g) ?? [])
        .slice(0, 3)
        .map((part) => Number(part).toString(16).padStart(2, '0'))
        .join('')}`.toUpperCase()
    const theme = (name: string) =>
      page.evaluate((value) => {
        document.documentElement.dataset.theme = value
      }, name)
    await theme('dark')
    const dark = await read()
    assert(dark.frame === true, 'diagram: the source frame stays shown')
    assert(
      dark.labels?.includes('hermitboxd') && dark.labels.includes('S3'),
      'diagram: the drawing lacks its labels',
    )
    assert(
      hex(dark.fill) === dark.surface.toUpperCase(),
      `diagram: box fill ${dark.fill} is not --surface ${dark.surface}`,
    )
    await theme('light')
    const light = await read()
    assert(
      light.surface !== dark.surface &&
        hex(light.fill) === light.surface.toUpperCase(),
      `diagram: box fill ${light.fill} doesn't follow the light --surface ${light.surface}`,
    )
    assert(errors.length === 0, `diagram errors: ${errors.join('; ')}`)
  } finally {
    await context.close()
  }
}

async function main() {
  const executablePath = findChrome()
  const server = startStaticServer(join(site, 'dist'))
  let browser: Browser | undefined
  try {
    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    })
    await checkDesktopPage(browser, server.origin, 'get-started/quickstart/', {
      checkResize: true,
      checkKeyboard: true,
    })
    await checkDesktopPage(browser, server.origin, 'decisions/', {
      checkResize: true,
      checkTallTrack: true,
    })
    await checkDesktopPage(browser, server.origin, 'reference/protocol/', {
      checkTallTrack: true,
    })
    await checkDesktopPage(browser, server.origin, 'integrations/chatgpt/', {
      checkResize: true,
    })
    await checkDesktopPage(browser, server.origin, 'get-started/cli/')
    await checkDesktopPage(browser, server.origin, 'hosting/')
    await checkShortPageTallViewport(browser, server.origin)
    await checkClientRouterSwap(browser, server.origin)
    await checkDiagram(browser, server.origin)
    await checkPhoneAndResize(browser, server.origin)
    await checkEveryPageFits(browser, server.origin)
    console.log(
      'Site browser check: depth gauge, scroll-spy, links, markdown, keyboard, client swaps, diagrams, phone layout and every page at three widths pass',
    )
  } finally {
    await browser?.close()
    server.stop()
  }
}

await main()
