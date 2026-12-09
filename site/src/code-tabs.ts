// SPDX-License-Identifier: AGPL-3.0-only
/** Language tabs for the same example in each SDK: consecutive code frames in TypeScript, Python
 * and Rust become one frame with the design system's frame tabs (`.hb-frame__tabs`). The language
 * a reader picks is picked in every group on the page, and on the next page, so a Python reader
 * reads Python throughout. The Markdown stays as written: without this script, and in the
 * Markdown twins and llms.txt, every language shows one after another. Not for any other block
 * (a shell command, its output) and not for blocks a paragraph separates. */

/** The frame strip's name for each SDK language (markdown.ts's labels), in tab order. */
export const tabLanguages = ['typescript', 'python', 'rust'] as const
const KEY = 'hermitbox-docs-language'

/** The groups among a page's code frames, by index: runs of two or more adjacent frames, each in
 * a different SDK language. `adjacent[i]` says frame i directly follows frame i - 1. */
export function tabRuns(
  languages: ReadonlyArray<string>,
  adjacent: ReadonlyArray<boolean>,
): number[][] {
  const runs: number[][] = []
  let run: number[] = []
  const close = () => {
    if (run.length > 1) runs.push(run)
    run = []
  }
  languages.forEach((language, index) => {
    const sdk = (tabLanguages as ReadonlyArray<string>).includes(language)
    const repeats = run.some((at) => languages[at] === language)
    if (!sdk || !adjacent[index] || repeats) close()
    if (sdk) run.push(index)
  })
  close()
  return runs
}

function remembered() {
  try {
    return localStorage.getItem(KEY)
  } catch {
    return null
  }
}

function remember(language: string) {
  try {
    localStorage.setItem(KEY, language)
  } catch {
    // A private window or blocked storage: the choice holds for this page only.
  }
}

const language = (frame: Element) =>
  frame.querySelector('.hb-frame__bar .nm b')?.textContent?.trim() ?? ''

/** The element before this one, past blank text. */
function previous(element: Element) {
  let node = element.previousSibling
  while (node && node.nodeType === Node.TEXT_NODE && !node.textContent?.trim())
    node = node.previousSibling
  return node
}

let groups = 0

/** Merge one run of frames into the first: its strip takes a tab per language and the copy
 * button copies the language shown. */
function merge(frames: Element[]) {
  const [host] = frames
  const bar = host?.querySelector('.hb-frame__bar')
  const copy = bar?.querySelector<HTMLButtonElement>('.hb-frame__copy')
  if (!host || !bar || !copy) return
  const group = ++groups
  const tabs = document.createElement('div')
  tabs.className = 'hb-frame__tabs'
  tabs.setAttribute('role', 'tablist')
  tabs.setAttribute('aria-label', 'Language')
  const panels = frames.map((frame, index) => {
    const pre = frame.querySelector('pre')
    const text =
      frame.querySelector<HTMLElement>('.hb-frame__copy')?.dataset.copyText ??
      ''
    const name = language(frame)
    const tab = document.createElement('button')
    tab.type = 'button'
    tab.textContent = name
    tab.id = `code-tab-${group}-${index}`
    tab.setAttribute('role', 'tab')
    tab.dataset.language = name
    tabs.append(tab)
    if (pre) {
      pre.id = `code-panel-${group}-${index}`
      pre.setAttribute('role', 'tabpanel')
      pre.setAttribute('aria-labelledby', tab.id)
      tab.setAttribute('aria-controls', pre.id)
      if (frame !== host) host.append(pre)
    }
    if (frame !== host) frame.remove()
    return { name, tab, pre, text }
  })
  bar.querySelector('.nm')?.remove()
  bar.prepend(tabs)
  host.setAttribute('data-code-tabs', '')
  const show = (name: string) => {
    const chosen = panels.find((panel) => panel.name === name) ?? panels[0]
    for (const panel of panels) {
      const on = panel === chosen
      panel.tab.setAttribute('aria-selected', String(on))
      panel.tab.tabIndex = on ? 0 : -1
      if (panel.pre) panel.pre.hidden = !on
    }
    if (chosen) {
      copy.dataset.copyText = chosen.text
      copy.setAttribute('aria-label', `Copy the ${chosen.name} block`)
    }
  }
  ;(host as HTMLElement & { showLanguage?: typeof show }).showLanguage = show
  show(remembered() ?? '')
}

/** Show `name` in every group on the page, keeping the clicked group where it was on screen. */
function choose(name: string, clicked: Element) {
  const before = clicked.getBoundingClientRect().top
  for (const frame of document.querySelectorAll('[data-code-tabs]'))
    (
      frame as HTMLElement & { showLanguage?: (name: string) => void }
    ).showLanguage?.(name)
  scrollBy(0, clicked.getBoundingClientRect().top - before)
  remember(name)
}

function start() {
  const frames = [
    ...document.querySelectorAll('.sl-markdown-content .hb-frame'),
  ].filter((frame) => !frame.hasAttribute('data-code-tabs'))
  const runs = tabRuns(
    frames.map(language),
    frames.map(
      (frame, index) => index > 0 && previous(frame) === frames[index - 1],
    ),
  )
  for (const run of runs) merge(run.map((index) => frames[index] as Element))
}

if (typeof document !== 'undefined') {
  document.addEventListener('astro:page-load', start)
  document.addEventListener('click', (event) => {
    const tab = (event.target as Element).closest?.(
      '[data-code-tabs] [role="tab"]',
    ) as HTMLElement | null
    if (tab?.dataset.language) choose(tab.dataset.language, tab)
  })
  document.addEventListener('keydown', (event) => {
    const tab = (event.target as Element).closest?.(
      '[data-code-tabs] [role="tab"]',
    ) as HTMLElement | null
    if (!tab || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
    const all = [...(tab.parentElement?.children ?? [])] as HTMLElement[]
    const step = event.key === 'ArrowRight' ? 1 : -1
    const next = all[(all.indexOf(tab) + step + all.length) % all.length]
    if (!next?.dataset.language) return
    choose(next.dataset.language, next)
    next.focus()
    event.preventDefault()
  })
}
