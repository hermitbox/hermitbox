// SPDX-License-Identifier: AGPL-3.0-only
/** Starts the design system's live parts on each docs page (bundle.js, loaded deferred in the
 * head): every scene and the 404's stopped box, on each of the client router's page loads, and
 * stops the scenes of a page as it is swapped out. Starts and stops the depth gauge (`depth.ts`)
 * on the same lifecycle, because the vendored `Hermitbox.depth` matched the footer's `#_top` link
 * as the last section, never refreshed depths on resize and ignored track scrolling. Keeps each
 * scene's fade on the page colour when the theme changes. Not Hermitbox.mount: its copy buttons
 * report "copied" when the clipboard refuses, and its theme switch keeps the choice nowhere
 * (copy.js and ThemeSelect). */

import { type DepthHandle, mountDepth } from './depth.ts'

type Crab = object
type Scene = {
  o: { fade: string | null; fadeTop: string | null }
  w: number
  h: number
  reduced: boolean
  add(x: number, y: number, options: object): Crab
  anim(crab: Crab, name: string): void
  step(seconds: number): void
  draw(): void
  destroy(): void
}
type Design = {
  Scene: new (element: Element) => Scene
}

const design = () => (window as unknown as { Hermitbox?: Design }).Hermitbox
const page = (element: Element) =>
  getComputedStyle(element).getPropertyValue('--bg').trim()
/** The scenes running on the page now. */
const scenes = new Map<Element, Scene>()
/** The depth gauges running on the page now. */
const gauges = new Map<Element, DepthHandle>()

function startGauges() {
  for (const element of document.querySelectorAll('[data-hb-depth]')) {
    if (gauges.has(element)) continue
    gauges.set(element, mountDepth(element))
  }
}

function startScenes() {
  const parts = design()
  if (!parts) return
  for (const element of document.querySelectorAll('[data-hb-scene]')) {
    if (scenes.has(element)) continue
    const scene = new parts.Scene(element)
    scenes.set(element, scene)
    if (element.hasAttribute('data-hb-404')) {
      const crab = scene.add(Math.round(scene.w * 0.72), scene.h - 6, {
        mode: 'stopped',
        quiet: true,
        name: '404',
      })
      scene.anim(crab, 'stopped')
      scene.step(0.05)
      scene.draw()
    }
  }
}

document.addEventListener('astro:page-load', () => {
  startGauges()
  if (design()) startScenes()
  else addEventListener('DOMContentLoaded', startScenes, { once: true })
})
// The old page is still in the document here: its scenes and depth gauge listeners go with it,
// so a session of swaps keeps one of each.
document.addEventListener('astro:before-swap', () => {
  for (const [element, scene] of scenes) {
    scene.destroy()
    scenes.delete(element)
  }
  for (const [element, gauge] of gauges) {
    gauge.destroy()
    gauges.delete(element)
  }
})
new MutationObserver(() => {
  for (const [element, scene] of scenes) {
    const fades = element as HTMLElement
    if (fades.dataset.fadeTop === 'page') scene.o.fadeTop = page(element)
    if (fades.dataset.fadeBottom === 'page') scene.o.fade = page(element)
    if (scene.reduced) scene.draw()
  }
}).observe(document.documentElement, { attributeFilter: ['data-theme'] })

document.addEventListener('click', (event) => {
  if ((event.target as Element).closest('[data-open-search-proxy]'))
    document.querySelector<HTMLButtonElement>('[data-open-search]')?.click()
})
