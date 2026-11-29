// SPDX-License-Identifier: AGPL-3.0-only
/** Starts the design system's live parts on each docs page (bundle.js, loaded deferred in the
 * head): every scene, the depth gauge and the 404's stopped box, on each of the client router's
 * page loads, and stops the scenes and the gauge of a page as it is swapped out. Keeps each scene's fade on the
 * page colour when the theme changes. Not Hermitbox.mount: its copy buttons report "copied" when
 * the clipboard refuses, and its theme switch keeps the choice nowhere (copy.js and ThemeSelect). */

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
/** Hermitbox.depth's handle; a second call on the same nav returns the same one. */
type Gauge = { destroy(): void }
type Design = {
  Scene: new (element: Element) => Scene
  depth(element: Element): Gauge
}

const design = () => (window as unknown as { Hermitbox?: Design }).Hermitbox
const page = (element: Element) =>
  getComputedStyle(element).getPropertyValue('--bg').trim()
/** The scenes running on the page now. */
const scenes = new Map<Element, Scene>()

function start() {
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
  // Hermitbox.depth returns the same handle for a gauge it already fills, so none is filled twice.
  for (const element of document.querySelectorAll('[data-hb-depth]'))
    parts.depth(element)
}

document.addEventListener('astro:page-load', () => {
  if (design()) start()
  else addEventListener('DOMContentLoaded', start, { once: true })
})
// The old page is still in the document here: its gauge's window scroll and resize listeners go
// with it, so a session of swaps keeps one of each.
document.addEventListener('astro:before-swap', () => {
  for (const [element, scene] of scenes) {
    scene.destroy()
    scenes.delete(element)
  }
  const parts = design()
  if (parts)
    for (const element of document.querySelectorAll('[data-hb-depth]'))
      parts.depth(element).destroy()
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
