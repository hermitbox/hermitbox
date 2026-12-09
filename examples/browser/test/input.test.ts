/** Tests of how the browser demo reads its page's messages and its address bar. */
import { expect, test } from 'bun:test'
import { read, readView } from '../src/input.ts'
import { limits } from '../src/limits.ts'
import { agent, destination } from '../src/session.ts'

const view = { width: 800, height: 600, scale: 1, mobile: false }

test('a view is held inside the limits', () => {
  expect(readView({ w: 390, h: 700, s: 3, m: true })).toEqual({
    width: 390,
    height: 700,
    scale: 2,
    mobile: true,
  })
  expect(readView({ w: 1, h: 99999 })).toMatchObject({
    width: limits.viewMin,
    height: limits.viewHeight,
  })
  expect(readView({ w: '390', h: 700 })).toBeNull()
})

test('a click is a press and a release of the button pressed', () => {
  expect(
    read('{"t":"mouse","e":"down","x":10,"y":20,"b":0,"n":1}', view),
  ).toEqual({
    t: 'input',
    method: 'Input.dispatchMouseEvent',
    params: {
      type: 'mousePressed',
      x: 10,
      y: 20,
      button: 'left',
      buttons: 1,
      clickCount: 1,
      modifiers: 0,
    },
  })
  const up = read('{"t":"mouse","e":"up","x":10,"y":20,"b":2,"n":1}', view)
  expect(up?.t === 'input' && up.params).toMatchObject({
    type: 'mouseReleased',
    button: 'right',
    buttons: 0,
  })
})

test('a move carries the buttons held, so a drag drags', () => {
  const drag = read('{"t":"mouse","e":"move","x":5,"y":5,"hb":1}', view)
  expect(drag?.t === 'input' && drag.params).toMatchObject({
    type: 'mouseMoved',
    button: 'left',
    buttons: 1,
  })
  const hover = read('{"t":"mouse","e":"move","x":5,"y":5}', view)
  expect(hover?.t === 'input' && hover.params).toMatchObject({ button: 'none' })
})

test('a point off the view, or a wheel past its step, is held to the edge', () => {
  const off = read('{"t":"mouse","e":"down","x":801,"y":-5}', view)
  expect(off?.t === 'input' && off.params).toMatchObject({ x: 800, y: 0 })
  const far = read(
    `{"t":"wheel","x":1,"y":1,"dx":0,"dy":${limits.wheelStep * 9}}`,
    view,
  )
  expect(far?.t === 'input' && far.params).toMatchObject({
    deltaY: limits.wheelStep,
  })
  expect(read('{"t":"wheel","x":1,"y":1,"dx":"a","dy":3}', view)).toBeNull()
  expect(read('{"t":"wheel","x":1,"y":1,"dx":0,"dy":300}', view)).toEqual({
    t: 'input',
    method: 'Input.dispatchMouseEvent',
    params: {
      type: 'mouseWheel',
      x: 1,
      y: 1,
      deltaX: 0,
      deltaY: 300,
      modifiers: 0,
    },
  })
})

test('a key that types is a key down with its text; one that types nothing is raw', () => {
  const typed = read(
    '{"t":"key","e":"down","key":"a","code":"KeyA","kc":65,"text":"a"}',
    view,
  )
  expect(typed?.t === 'input' && typed.params).toMatchObject({
    type: 'keyDown',
    text: 'a',
    windowsVirtualKeyCode: 65,
  })
  const arrow = read(
    '{"t":"key","e":"down","key":"ArrowDown","code":"ArrowDown","kc":40}',
    view,
  )
  expect(arrow?.t === 'input' && arrow.params).toMatchObject({
    type: 'rawKeyDown',
  })
  expect(read('{"t":"text","s":"héllo"}', view)).toEqual({
    t: 'input',
    method: 'Input.insertText',
    params: { text: 'héllo' },
  })
})

test('anything else is dropped', () => {
  expect(read('not json', view)).toBeNull()
  expect(read('{"t":"eval","code":"1"}', view)).toBeNull()
  expect(read('x'.repeat(limits.messageChars + 1), view)).toBeNull()
  expect(read('{"t":"go","url":5}', view)).toBeNull()
  expect(read('{"t":"back"}', view)).toEqual({ t: 'back' })
})

test('the address bar opens an address, searches other text, and opens no credentials', () => {
  expect(destination('example.com')).toBe('https://example.com/')
  expect(destination('http://localhost:8080/x')).toBe('http://localhost:8080/x')
  expect(destination('hermit crabs')).toBe(
    'https://duckduckgo.com/?q=hermit%20crabs',
  )
  expect(destination('file:///etc/passwd')).toBe(
    'https://duckduckgo.com/?q=file%3A%2F%2F%2Fetc%2Fpasswd',
  )
  expect(destination('https://a:b@example.com')).toBeNull()
  expect(destination('a:b@example.com/x')).toBeNull()
  expect(destination('user@example.com')).toBeNull()
})

test('the user agent drops the headless word, and is Chrome on Android on a phone', () => {
  const own =
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/143.0.7499.4 Safari/537.36'
  expect(agent(own, false)).not.toContain('Headless')
  expect(agent(own, true)).toContain('Android')
  expect(agent(own, true)).toContain('Chrome/143.0.0.0 Mobile')
})
