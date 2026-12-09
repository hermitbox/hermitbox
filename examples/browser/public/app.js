/**
 * The page: one click makes the visitor's own browser, after a Turnstile check; then the page
 * opens a socket to it, shows the frames Chromium sends, and sends back the visitor's clicks,
 * scrolling, touches and keys, the address bar and the tabs. The browser's id is in the
 * address's hash and in this browser's storage, so coming back finds the same browser, and the
 * line under the tabs says how long it took to wake. Nothing is made on load.
 */
const $ = (id) => document.getElementById(id)
const KEY = 'hermitbox-browser'
const ID = /^[0-9a-f]{32}$/
/** What a socket close means (browser.ts, `CLOSE`). */
const CLOSE = { idle: 4000, replaced: 4001, gone: 4004, failed: 4011 }
/** How a frame starts (session.ts): the image's base64 follows, then `"}`. */
const FRAME = '{"t":"frame","d":"'
/** CDP's modifier bits: Alt, Control, Meta, Shift. */
const modifiers = (e) =>
  (e.altKey ? 1 : 0) |
  (e.ctrlKey ? 2 : 0) |
  (e.metaKey ? 4 : 0) |
  (e.shiftKey ? 8 : 0)

const config = await (await fetch('/api/config')).json()
const l = config.limits
const coarse = matchMedia('(pointer: coarse)').matches
let id = ''
let name = ''
let socket = null
/** The view the browser was last told: CSS pixels, scale, phone. */
let view = null
/** When the socket opened, until the first frame: what the visitor waits for. */
let opening = 0
let how = ''
let retries = 0

function span(ms) {
  const h = Math.round(ms / 3600000)
  return h >= 1 ? `${h} h` : `${Math.round(ms / 60000)} min`
}
const seconds = (ms) => `${(ms / 1000).toFixed(2)} s`

function remember(value) {
  try {
    if (value) localStorage.setItem(KEY, value)
    else localStorage.removeItem(KEY)
  } catch {
    // Storage blocked: the address's hash still finds the browser.
  }
  history.replaceState(null, '', value ? `#${value}` : location.pathname)
}

function recalled() {
  const hash = location.hash.slice(1)
  if (hash === 'new') return ''
  if (ID.test(hash)) return hash
  try {
    const kept = localStorage.getItem(KEY) ?? ''
    return ID.test(kept) ? kept : ''
  } catch {
    return ''
  }
}

/** The line under the tabs: what happened last, and how long it took. */
function line(html, error = false) {
  $('line').innerHTML = html
  $('line').className = error ? 'line err' : 'line'
}
const esc = (text) =>
  String(text).replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c],
  )

function cover(text, button, action) {
  $('cover').hidden = !text
  $('cover-text').textContent = text ?? ''
  $('cover-go').hidden = !button
  $('cover-go').textContent = button ?? ''
  $('cover-go').onclick = action ?? null
}

function controls(on) {
  for (const b of ['addr', 'reload', 'kbd']) $(b).disabled = !on
  if (!on) $('back').disabled = $('forward').disabled = true
}

/** The view the page has room for, in CSS pixels; the browser draws at that size. */
function measure() {
  const box = $('view').getBoundingClientRect()
  return {
    w: Math.max(l.viewMin, Math.min(l.viewWidth, Math.floor(box.width))),
    h: Math.max(l.viewMin, Math.min(l.viewHeight, Math.floor(box.height))),
    s: Math.min(2, Math.max(1, Math.round(devicePixelRatio || 1))),
    m: coarse,
  }
}

function place(v) {
  $('shot').style.width = `${v.w}px`
  $('shot').style.height = `${v.h}px`
}

function send(message) {
  if (socket?.readyState === WebSocket.OPEN)
    socket.send(JSON.stringify(message))
}

const WOKE = {
  made: (s) => `Your browser is ready, made in <b>${s}</b>.`,
  awake: (s) => `Your browser was awake: back in <b>${s}</b>.`,
  memory: (s) =>
    `Woke from sleep in <b>${s}</b>, with every tab as you left it.`,
  files: (s) =>
    `Started again in <b>${s}</b>: it was stopped to make room, so your tabs reopened and your cookies are kept.`,
}

function paintTabs(tabs, active) {
  const list = $('tabs')
  list.replaceChildren()
  for (const tab of tabs) {
    const item = document.createElement('div')
    item.className = tab.id === active ? 'tab on' : 'tab'
    const label = document.createElement('button')
    label.type = 'button'
    label.className = 't'
    label.textContent =
      tab.url === 'about:blank' ? 'new tab' : tab.title || tab.url
    label.title = tab.url
    label.onclick = () => send({ t: 'show', tab: tab.id })
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'x'
    close.textContent = 'x'
    close.title = 'close tab'
    close.onclick = () => send({ t: 'close', tab: tab.id })
    item.append(label, close)
    list.append(item)
  }
  const add = document.createElement('button')
  add.type = 'button'
  add.className = 'add'
  add.textContent = '+'
  add.title = 'new tab'
  add.onclick = () => send({ t: 'new' })
  list.append(add)
}

function onMessage(text) {
  if (text.startsWith(FRAME)) {
    const data = text.slice(FRAME.length, -2)
    $('shot').src = `data:image/jpeg;base64,${data}`
    if (opening) {
      const waited = performance.now() - opening
      opening = 0
      $('shot').hidden = false
      cover()
      line(WOKE[how]?.(seconds(waited)) ?? '')
      controls(true)
      retries = 0
    }
    return
  }
  const m = JSON.parse(text)
  if (m.t === 'status')
    line(m.text === 'making' ? 'Making your browser' : 'Waking your browser')
  else if (m.t === 'ready') how = m.how
  else if (m.t === 'tabs') paintTabs(m.tabs, m.active)
  else if (m.t === 'nav') {
    if (document.activeElement !== $('addr'))
      $('addr').value = m.url === 'about:blank' ? '' : m.url
    if ('back' in m) {
      $('back').disabled = !m.back
      $('forward').disabled = !m.forward
    }
  } else if (m.t === 'note') line(esc(m.text))
  else if (m.t === 'busy' || m.t === 'failed') {
    controls(false)
    cover(m.text, 'try again', () => connect())
    line(esc(m.text), true)
  } else if (m.t === 'asleep') {
    // Shown by the close that follows.
  }
}

function connect() {
  socket?.close()
  cover('Waking your browser')
  view = measure()
  place(view)
  const query = new URLSearchParams({
    w: view.w,
    h: view.h,
    s: view.s,
    m: view.m ? '1' : '0',
  })
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const ws = new WebSocket(
    `${scheme}//${location.host}/api/browsers/${id}/screen?${query}`,
  )
  socket = ws
  opening = performance.now()
  how = ''
  const ticking = setInterval(() => {
    if (opening && ws === socket)
      $('cover-text').textContent =
        `Waking your browser · ${seconds(performance.now() - opening)}`
    else clearInterval(ticking)
  }, 100)
  ws.onmessage = (event) => ws === socket && onMessage(event.data)
  ws.onclose = (event) => {
    if (ws !== socket) return
    socket = null
    opening = 0
    controls(false)
    if (event.code === CLOSE.idle) {
      if ($('cover').hidden || $('cover-go').hidden)
        cover(
          'Your browser fell asleep after a while untouched. Its tabs are kept.',
          'wake it',
          () => connect(),
        )
    } else if (event.code === CLOSE.replaced)
      cover('Your browser is open in another tab.', 'show it here', () =>
        connect(),
      )
    else if (event.code === CLOSE.gone) {
      remember('')
      cover(
        'That browser is gone: browsers are deleted a day after their last use.',
        'get a new one',
        () => {
          location.hash = 'new'
          location.reload()
        },
      )
    } else if (retries < 3) {
      // A dropped connection: the browser is still there, so the page opens it again.
      retries++
      setTimeout(connect, 1000 * retries)
    } else
      cover('The connection to your browser keeps dropping.', 'try again', () =>
        connect(),
      )
  }
}

// The screen: pointer and wheel, at the view's own CSS pixels.
const shot = $('shot')
function point(e) {
  const box = shot.getBoundingClientRect()
  return {
    x: Math.round(e.clientX - box.left),
    y: Math.round(e.clientY - box.top),
  }
}
let moving = null
shot.addEventListener('pointerdown', (e) => {
  e.preventDefault()
  shot.setPointerCapture(e.pointerId)
  // On a desktop the keys go to the browser at once; a phone's keyboard opens from `keys`.
  if (!coarse) $('keys').focus({ preventScroll: true })
  send({
    t: 'mouse',
    e: 'down',
    ...point(e),
    b: e.button,
    n: e.pointerType === 'mouse' ? e.detail || 1 : 1,
    m: modifiers(e),
  })
})
shot.addEventListener('pointerup', (e) => {
  send({
    t: 'mouse',
    e: 'up',
    ...point(e),
    b: e.button,
    n: e.pointerType === 'mouse' ? e.detail || 1 : 1,
    m: modifiers(e),
  })
})
shot.addEventListener('pointercancel', (e) => {
  send({ t: 'mouse', e: 'up', ...point(e), b: 0, n: 1, m: 0 })
})
shot.addEventListener('pointermove', (e) => {
  // One move a frame: the browser needs no more.
  const first = moving === null
  moving = { ...point(e), hb: e.buttons, m: modifiers(e) }
  if (first)
    requestAnimationFrame(() => {
      send({ t: 'mouse', e: 'move', ...moving })
      moving = null
    })
})
shot.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault()
    const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? view.h : 1
    send({
      t: 'wheel',
      ...point(e),
      dx: e.deltaX * unit,
      dy: e.deltaY * unit,
      m: modifiers(e),
    })
  },
  { passive: false },
)
shot.addEventListener('contextmenu', (e) => e.preventDefault())

// Keys: a hidden field holds the focus, so a phone's keyboard can open and typing reaches it.
const keys = $('keys')
function key(e, type) {
  const text =
    type === 'down' && e.key === 'Enter'
      ? '\r'
      : type === 'down' && e.key.length === 1 && !e.ctrlKey && !e.metaKey
        ? e.key
        : ''
  send({
    t: 'key',
    e: type,
    key: e.key,
    code: e.code,
    kc: e.keyCode,
    text,
    m: modifiers(e),
  })
}
// Ctrl+V or Cmd+V is left to this page, so its paste event below carries the clipboard's text: the
// remote browser can't read this machine's clipboard.
const pastes = (e) =>
  (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'v'
keys.addEventListener('keydown', (e) => {
  // A phone's keyboard says "Unidentified"; its text arrives as input instead.
  if (e.key === 'Unidentified' || e.isComposing || e.keyCode === 229) return
  if (pastes(e)) return
  e.preventDefault()
  key(e, 'down')
})
keys.addEventListener('keyup', (e) => {
  if (e.key === 'Unidentified' || e.isComposing || e.keyCode === 229) return
  if (pastes(e)) return
  e.preventDefault()
  key(e, 'up')
})
keys.addEventListener('beforeinput', (e) => {
  e.preventDefault()
  const press = (k, code, kc, text = '') => {
    send({ t: 'key', e: 'down', key: k, code, kc, text, m: 0 })
    send({ t: 'key', e: 'up', key: k, code, kc, m: 0 })
  }
  if (e.inputType === 'deleteContentBackward')
    press('Backspace', 'Backspace', 8)
  else if (
    e.inputType === 'insertLineBreak' ||
    e.inputType === 'insertParagraph'
  )
    press('Enter', 'Enter', 13, '\r')
  else if (e.data) send({ t: 'text', s: e.data.slice(0, l.textChars) })
})
keys.addEventListener('paste', (e) => {
  e.preventDefault()
  const text = e.clipboardData?.getData('text/plain')
  if (text) send({ t: 'text', s: text.slice(0, l.textChars) })
})
$('kbd').onclick = () => keys.focus()

// The bar.
$('go-form').onsubmit = (e) => {
  e.preventDefault()
  const typed = $('addr').value.trim()
  if (!typed) return
  send({ t: 'go', url: typed })
  $('addr').blur()
  if (!coarse) keys.focus({ preventScroll: true })
}
$('back').onclick = () => send({ t: 'back' })
$('forward').onclick = () => send({ t: 'forward' })
$('reload').onclick = () => send({ t: 'reload' })
$('addr').onfocus = () => $('addr').select()

let resizing = 0
addEventListener('resize', () => {
  clearTimeout(resizing)
  resizing = setTimeout(() => {
    if (!socket) return
    const next = measure()
    if (view && next.w === view.w && next.h === view.h && next.s === view.s)
      return
    view = next
    place(view)
    send({ t: 'view', ...view })
  }, 200)
})
// A page that comes back into view finds its socket closed if the phone slept: it reopens.
document.addEventListener('visibilitychange', () => {
  if (
    document.visibilityState === 'visible' &&
    id &&
    !socket &&
    $('cover-go').hidden
  )
    connect()
})

/** The widget of the last attempt: removed before the next, so a retry gets a fresh token. */
let widget = null
function turnstileToken() {
  return new Promise((resolve, reject) => {
    const box = $('ts')
    const go = () => {
      if (widget !== null) window.turnstile.remove(widget)
      widget = window.turnstile.render(box, {
        sitekey: config.siteKey,
        appearance: 'interaction-only',
        callback: resolve,
        'error-callback': () =>
          reject(new Error('the check that you are a person failed')),
        'before-interactive-callback': () => {
          box.classList.add('shown')
          line('One check that you are a person: bottom right')
        },
        'after-interactive-callback': () => box.classList.remove('shown'),
      })
    }
    const wait = () => (window.turnstile ? go() : setTimeout(wait, 30))
    wait()
  })
}

/** Makes the visitor's browser; false, with the reason shown, when it can't. */
async function create() {
  line('Checking that you are a person')
  let token
  try {
    token = await turnstileToken()
  } catch (error) {
    line(`${esc(error.message)}. Try again.`, true)
    return false
  }
  let answer
  let body
  try {
    answer = await fetch('/api/browsers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    })
    body = await answer.json()
  } catch (error) {
    line(`The request failed (${esc(error.message)}). Try again.`, true)
    return false
  }
  if (!answer.ok) {
    line(
      esc(body.error ?? `The demo answered ${answer.status}. Try again.`),
      true,
    )
    return false
  }
  id = body.id
  name = body.name
  remember(id)
  $('s-name').textContent = name
  return true
}

$('s-code').onclick = () => {
  const showing = !$('first').hidden && !$('how').hidden
  $('how').hidden = false
  $('first').hidden = showing
  if (!showing) $('how').scrollIntoView({ behavior: 'smooth' })
}
$('s-fill').textContent =
  `sleeps when you leave, or after ${span(l.idleMs)} untouched · deleted ${span(l.lifetimeMs)} after your last use`
$('limits').textContent =
  `yours for ${span(l.lifetimeMs)} after your last visit, ${l.maxAgeDays} days at most`
$('copy-cli').onclick = async () => {
  const lines = [...document.querySelectorAll('.cli code')]
    .map((code) => code.textContent)
    .join('\n')
  await navigator.clipboard.writeText(lines).catch(() => undefined)
  $('copy-cli').textContent = 'copied'
}
$('how-link').onclick = (event) => {
  event.preventDefault()
  $('how').hidden = false
  $('how').scrollIntoView({ behavior: 'smooth' })
}

const recall = recalled()
if (recall) {
  const answer = await fetch(`/api/browsers/${recall}`).catch(() => null)
  if (answer?.ok) {
    const state = await answer.json()
    id = recall
    name = state.name
    remember(id)
    $('s-name').textContent = name
  } else if (answer?.status === 404) {
    remember('')
    line(
      'That browser is gone: browsers are deleted a day after their last use. Get a new one.',
    )
  } else {
    // Unreachable is not gone: the id stays, and a reload finds the browser.
    id = recall
  }
}
// Until a browser is made, the first screen comes back after a refusal, with the reason under
// it, so the visitor can try again without reloading.
while (!id) {
  $('first').hidden = false
  $('get').hidden = false
  $('get').focus()
  await new Promise((resolve) => {
    $('get').onclick = resolve
  })
  $('first').hidden = true
  if (!(await create())) {
    const why = $('c-err') ?? document.createElement('p')
    why.id = 'c-err'
    why.textContent = $('line').textContent
    $('get').after(why)
  }
}
$('first').hidden = true
connect()
