/**
 * What a visitor's page may send about their browser, read and bounded, and the CDP command
 * each pointer, wheel and key message becomes. Coordinates are in the page's own view of the
 * screen, which is the browser's viewport (`view`), so they pass through unchanged.
 *
 * Not for: navigation and tabs, which browser.ts answers with several commands.
 */
import { limits } from './limits.ts'

/** The visitor's screen: its size in CSS pixels, its pixel ratio, and whether it is a phone. */
export type View = {
  width: number
  height: number
  scale: number
  mobile: boolean
}

/** A message from the page, once read. */
export type Message =
  | { t: 'view'; view: View }
  | { t: 'go'; url: string }
  | { t: 'back' | 'forward' | 'reload' | 'new' }
  | { t: 'show' | 'close'; tab: string }
  | { t: 'input'; method: string; params: Record<string, unknown> }

const BUTTONS = ['left', 'middle', 'right'] as const
/** CDP's `buttons` bit for each button, as the DOM's MouseEvent.buttons numbers them. */
const BUTTON_BITS = { left: 1, right: 2, middle: 4 } as const
const MOUSE = {
  down: 'mousePressed',
  up: 'mouseReleased',
  move: 'mouseMoved',
} as const
const KEY = { down: 'keyDown', up: 'keyUp' } as const

const whole = (value: unknown, low: number, high: number) =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(high, Math.max(low, Math.round(value)))
    : null
const text = (value: unknown, most: number) =>
  typeof value === 'string' && value.length <= most ? value : null

/** The view a page asks for, bounded by the demo's limits. */
export function readView(value: Record<string, unknown>): View | null {
  const width = whole(value.w, limits.viewMin, limits.viewWidth)
  const height = whole(value.h, limits.viewMin, limits.viewHeight)
  const scale =
    typeof value.s === 'number' && value.s >= 1 ? Math.min(2, value.s) : 1
  if (width === null || height === null) return null
  return { width, height, scale, mobile: value.m === true }
}

/** Reads one message from the page; null for anything else, which is dropped. */
export function read(data: string, view: View): Message | null {
  if (data.length > limits.messageChars) return null
  let value: Record<string, unknown>
  try {
    value = JSON.parse(data)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const modifiers = whole(value.m, 0, 15) ?? 0
  switch (value.t) {
    case 'view': {
      const asked = readView(value)
      return asked && { t: 'view', view: asked }
    }
    case 'go': {
      const url = text(value.url, limits.urlChars)
      return url === null ? null : { t: 'go', url }
    }
    case 'back':
    case 'forward':
    case 'reload':
    case 'new':
      return { t: value.t }
    case 'show':
    case 'close': {
      const tab = text(value.tab, 64)
      return tab === null ? null : { t: value.t, tab }
    }
    case 'mouse': {
      const type = MOUSE[value.e as keyof typeof MOUSE]
      const x = whole(value.x, 0, view.width)
      const y = whole(value.y, 0, view.height)
      if (!type || x === null || y === null) return null
      // A move carries the buttons held (`hb`, as MouseEvent.buttons numbers them), so a drag
      // drags, and on a phone scrolls.
      const held = whole(value.hb, 0, 7) ?? 0
      const pressed = BUTTONS[whole(value.b, 0, 2) ?? 0] ?? 'left'
      const button =
        type !== 'mouseMoved'
          ? pressed
          : held & BUTTON_BITS.left
            ? 'left'
            : held & BUTTON_BITS.right
              ? 'right'
              : held & BUTTON_BITS.middle
                ? 'middle'
                : 'none'
      return {
        t: 'input',
        method: 'Input.dispatchMouseEvent',
        params: {
          type,
          x,
          y,
          button,
          buttons:
            type === 'mouseMoved'
              ? held
              : type === 'mousePressed'
                ? BUTTON_BITS[pressed]
                : 0,
          clickCount: whole(value.n, 0, 3) ?? 1,
          modifiers,
        },
      }
    }
    case 'wheel': {
      const x = whole(value.x, 0, view.width)
      const y = whole(value.y, 0, view.height)
      const dx = whole(value.dx, -limits.wheelStep, limits.wheelStep)
      const dy = whole(value.dy, -limits.wheelStep, limits.wheelStep)
      if (x === null || y === null || dx === null || dy === null) return null
      return {
        t: 'input',
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy, modifiers },
      }
    }
    case 'key': {
      const type = KEY[value.e as keyof typeof KEY]
      const key = text(value.key, 32)
      const code = text(value.code, 32) ?? ''
      const keyCode = whole(value.kc, 0, 255) ?? 0
      const typed = text(value.text, 4) ?? ''
      if (!type || key === null) return null
      return {
        t: 'input',
        method: 'Input.dispatchKeyEvent',
        params: {
          // A key that types nothing is a raw key down, as Chromium's own input sends it.
          type: type === 'keyDown' && !typed ? 'rawKeyDown' : type,
          key,
          code,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
          modifiers,
          ...(type === 'keyDown' && typed
            ? { text: typed, unmodifiedText: typed }
            : {}),
        },
      }
    }
    case 'text': {
      const typed = text(value.s, limits.textChars)
      return typed
        ? { t: 'input', method: 'Input.insertText', params: { text: typed } }
        : null
    }
    default:
      return null
  }
}
