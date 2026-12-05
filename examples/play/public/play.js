// SPDX-License-Identifier: Apache-2.0
/**
 * The playground page: it asks for a Turnstile token, starts a session, and draws one pane per
 * sandbox, each with its terminal (xterm.js), its buttons and a log of how long each took. It
 * talks only to the playground's Worker; it never sees a Hermitbox key.
 */

const boxes = document.getElementById('boxes')
const startButton = document.getElementById('start-button')
const startNote = document.getElementById('start-note')
const template = document.getElementById('box-template')
const panes = new Map()
let turnstileToken = ''
// Turnstile's script calls this once it has loaded (its `onload` parameter). The script is
// added only after the callback exists, so it can never load first and call nothing.
const turnstileLoaded = new Promise((resolve) => {
  window.playTurnstileLoaded = resolve
  const script = document.createElement('script')
  script.src =
    'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=playTurnstileLoaded'
  script.async = true
  document.head.append(script)
})

async function call(verb, body) {
  const response = await fetch(`/api/${verb}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  const value = await response.json().catch(() => ({}))
  if (!response.ok)
    throw Object.assign(
      new Error(value.error?.message ?? `The ${verb} failed`),
      { code: value.error?.code },
    )
  return value
}

const REFUSALS = {
  full: 'Every playground sandbox is in use. Try again in a few minutes.',
  rate_limited: 'This address has started enough sandboxes for now.',
  session_full: 'This session already has its sandbox and its fork.',
  no_room: 'The playground host is full right now. Try again in a minute.',
}

function explain(error) {
  return REFUSALS[error.code] ?? error.message
}

function log(pane, text) {
  const item = document.createElement('li')
  item.textContent = `${new Date().toLocaleTimeString()}  ${text}`
  pane.log.append(item)
  pane.log.scrollTop = pane.log.scrollHeight
}

function decode(base64) {
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
}

function connect(pane) {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
  const socket = new WebSocket(
    `${scheme}://${location.host}/api/terminal?box=${encodeURIComponent(pane.id)}`,
  )
  pane.socket = socket
  socket.addEventListener('open', () => {
    socket.send(
      JSON.stringify({
        type: 'resize',
        cols: pane.terminal.cols,
        rows: pane.terminal.rows,
      }),
    )
  })
  socket.addEventListener('message', (event) => {
    const frame = JSON.parse(event.data)
    if (frame.type === 'output') pane.terminal.write(decode(frame.bytes))
    else if (frame.type === 'exit')
      pane.terminal.write('\r\n[the shell ended; press a key for another]\r\n')
    else if (frame.type === 'play') played(pane, frame)
  })
  socket.addEventListener('close', () => {
    if (panes.get(pane.id) === pane && !pane.closed)
      setTimeout(() => connect(pane), 1000)
  })
}

function played(pane, frame) {
  if (frame.event === 'waking') setState(pane, 'waking')
  if (frame.event === 'woke') {
    setState(pane, 'running')
    log(pane, `woke on a keystroke in ${frame.ms} ms`)
  }
  if (frame.event === 'error') log(pane, `error: ${frame.message}`)
  if (frame.event === 'closed') pane.closed = true
  if (frame.event === 'replaced') {
    pane.closed = true
    pane.terminal.write(
      '\r\n[this terminal opened in another tab; reload here to take it back]\r\n',
    )
  }
}

function setState(pane, state) {
  pane.state.textContent = state
}

function addPane(box, title) {
  if (panes.has(box.id)) return panes.get(box.id)
  const node = template.content.firstElementChild.cloneNode(true)
  const pane = {
    id: box.id,
    node,
    log: node.querySelector('.log'),
    state: node.querySelector('.box-state'),
    terminal: new window.Terminal({
      cols: 80,
      rows: 20,
      convertEol: false,
      fontSize: 13,
    }),
    closed: false,
  }
  node.querySelector('.box-title').textContent = title
  setState(pane, box.state)
  pane.terminal.open(node.querySelector('.terminal'))
  pane.terminal.write('Press Enter to open the shell.\r\n')
  pane.terminal.onData((data) => {
    if (pane.socket?.readyState === WebSocket.OPEN)
      pane.socket.send(JSON.stringify({ type: 'stdin', data }))
  })
  for (const button of node.querySelectorAll('[data-verb]'))
    button.addEventListener('click', () => verb(pane, button))
  boxes.append(node)
  panes.set(box.id, pane)
  connect(pane)
  return pane
}

async function verb(pane, button) {
  const name = button.dataset.verb
  for (const each of pane.node.querySelectorAll('button')) each.disabled = true
  try {
    const result = await call(name, { box: pane.id })
    if (name === 'sleep') {
      setState(pane, 'sleeping')
      log(pane, `slept in ${result.ms} ms; type to wake it`)
    }
    if (name === 'snapshot') log(pane, `snapshot taken in ${result.ms} ms`)
    if (name === 'fork') {
      log(
        pane,
        `snapshot in ${result.snapshotMs} ms, fork made in ${result.ms} ms`,
      )
      const fork = result.boxes.find((box) => box.id === result.fork)
      const forkPane = addPane(fork, `Fork of ${pane.id}`)
      log(forkPane, `made from a snapshot in ${result.ms} ms`)
    }
    if (name === 'delete') {
      pane.closed = true
      pane.socket?.close()
      log(pane, `deleted in ${result.ms} ms`)
      setState(pane, 'deleted')
      panes.delete(pane.id)
      return
    }
  } catch (error) {
    log(pane, explain(error))
  }
  for (const each of pane.node.querySelectorAll('button')) each.disabled = false
}

async function start() {
  startButton.disabled = true
  try {
    const result = await call('start', { token: turnstileToken })
    const [box] = result.boxes
    const pane = addPane(box, `Sandbox ${box.id}`)
    log(pane, `made in ${result.ms} ms`)
    startButton.hidden = true
    document.getElementById('human-check').hidden = true
  } catch (error) {
    startNote.textContent = explain(error)
    startButton.disabled = false
    window.turnstile?.reset()
  }
}

async function resume() {
  const response = await fetch('/api/state', { method: 'POST' })
  if (!response.ok) return false
  const state = await response.json()
  for (const box of state.boxes)
    addPane(box, box.forkOf ? `Fork of ${box.forkOf}` : `Sandbox ${box.id}`)
  return state.boxes.length > 0
}

async function main() {
  startButton.addEventListener('click', start)
  if (await resume().catch(() => false)) {
    startButton.hidden = true
    return
  }
  const config = await (await fetch('/api/config')).json()
  turnstileLoaded.then(() =>
    window.turnstile.render('#human-check', {
      sitekey: config.turnstileSiteKey,
      callback: (token) => {
        turnstileToken = token
        startButton.disabled = false
      },
    }),
  )
}

main()
