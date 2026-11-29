// SPDX-License-Identifier: AGPL-3.0-only
/** Starts the design system's live parts on a docs page (bundle.js, loaded deferred in the head):
 * every scene, the depth gauge and the 404's stopped box, and keeps each scene's fade on the page
 * colour when the theme changes. Not Hermitbox.mount: its copy buttons report "copied" when the
 * clipboard refuses, and its theme switch keeps the choice nowhere (copy.js and ThemeSelect). */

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
}
type Design = {
  Scene: new (element: Element) => Scene
  depth(element: Element): void
}

const page = (element: Element) =>
  getComputedStyle(element).getPropertyValue('--bg').trim()

function start(design: Design) {
  const scenes: Array<[Element, Scene]> = []
  for (const element of document.querySelectorAll('[data-hb-scene]')) {
    const scene = new design.Scene(element)
    scenes.push([element, scene])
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
  for (const element of document.querySelectorAll('[data-hb-depth]'))
    design.depth(element)
  new MutationObserver(() => {
    for (const [element, scene] of scenes) {
      const fades = element as HTMLElement
      if (fades.dataset.fadeTop === 'page') scene.o.fadeTop = page(element)
      if (fades.dataset.fadeBottom === 'page') scene.o.fade = page(element)
      if (scene.reduced) scene.draw()
    }
  }).observe(document.documentElement, { attributeFilter: ['data-theme'] })
}

const ready = () => {
  const design = (window as unknown as { Hermitbox?: Design }).Hermitbox
  if (design) start(design)
}
if ((window as unknown as { Hermitbox?: Design }).Hermitbox) ready()
else addEventListener('DOMContentLoaded', ready, { once: true })

for (const button of document.querySelectorAll('[data-open-search-proxy]'))
  button.addEventListener('click', () =>
    document.querySelector<HTMLButtonElement>('[data-open-search]')?.click(),
  )
