/**
 * The page: makes a box after Turnstile, then joins its terminal over a
 * WebSocket that stays open while the box sleeps. It is not where any limit
 * is enforced; the Worker and the Durable Objects do that.
 */
const $ = (id) => document.getElementById(id)
const PROMPT =
  'Read https://github.com/hermitbox/hermitbox/tree/main/examples/box and explain how a Linux ' +
  'kernel runs inside a Cloudflare Durable Object there, then deploy it to my own Cloudflare ' +
  'account following its README.'

let config
let expiresAt = 0

function mb(bytes) {
  return `${(bytes / 1048576).toFixed(1)} MB`
}

function log(text) {
  const item = document.createElement('li')
  item.textContent = `${new Date().toLocaleTimeString()}  ${text}`
  $('log').prepend(item)
}

function showError(text) {
  $('error').textContent = text
  $('error').hidden = false
}

async function start() {
  config = await (await fetch('/api/config')).json()
  $('prompt').onclick = () => navigator.clipboard.writeText(PROMPT)
  const id = location.hash.slice(1)
  if (/^[0-9a-f]{32}$/.test(id)) return open(id)
  let token = ''
  const render = () =>
    window.turnstile.render('#turnstile', {
      sitekey: config.siteKey,
      callback: (t) => {
        token = t
        $('make').disabled = false
      },
    })
  if (window.turnstile) render()
  else window.addEventListener('load', render)
  $('make').onclick = async () => {
    $('make').disabled = true
    const answer = await fetch('/api/boxes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    })
    const body = await answer.json()
    if (!answer.ok) {
      showError(body.error)
      window.turnstile.reset()
      return
    }
    location.hash = body.id
    open(body.id)
  }
}

function open(id) {
  $('start').hidden = true
  $('machine').hidden = false
  const term = new window.Terminal({
    fontFamily: 'ui-monospace, Menlo, Consolas, monospace',
    fontSize: 14,
    theme: { background: '#000000' },
    cursorBlink: true,
  })
  const fit = new window.FitAddon.FitAddon()
  term.loadAddon(fit)
  term.open($('terminal'))
  fit.fit()
  term.focus()

  const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
  const ws = new WebSocket(
    `${scheme}://${location.host}/api/boxes/${id}/terminal`,
  )
  ws.binaryType = 'arraybuffer'
  const encoder = new TextEncoder()
  let state = 'connecting'
  // The server's clock stands still while it computes, so the page times things.
  let since = performance.now()
  let echoFrom = 0
  const elapsed = () => Math.round(performance.now() - since)

  const sendSize = () => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ t: 'resize', cols: term.cols, rows: term.rows }))
    }
  }
  ws.onopen = sendSize
  window.addEventListener('resize', () => {
    fit.fit()
    sendSize()
  })
  // The first output is the box's scrollback: answers xterm.js gives to the
  // old terminal queries in it would reach today's shell as typed text.
  let replaying = true
  term.onData((data) => {
    if (ws.readyState !== WebSocket.OPEN || replaying) return
    // A cursor-position report answers the shell's query, and arrives after
    // the shell gave up waiting for it: it would show up as typed text.
    if (data.startsWith('\u001b[') && /^.\[\d+;\d+R$/.test(data)) return
    if (state === 'asleep') {
      setState('waking')
      since = performance.now()
      echoFrom = since
    }
    // The box drops a message over its input limit, so a paste goes in pieces.
    const bytes = encoder.encode(data)
    const most = config.limits.inputBytes
    for (let at = 0; at < bytes.length; at += most) {
      ws.send(bytes.subarray(at, at + most))
    }
  })
  $('sleep').onclick = () => {
    since = performance.now()
    ws.send(JSON.stringify({ t: 'sleep' }))
  }
  $('share').onclick = () => navigator.clipboard.writeText(location.href)

  ws.onmessage = (event) => {
    if (typeof event.data !== 'string') {
      term.write(new Uint8Array(event.data), () => {
        replaying = false
      })
      if (echoFrom) {
        log(
          `Your key came back from the shell ${Math.round(performance.now() - echoFrom)} ms after you pressed it.`,
        )
        echoFrom = 0
      }
      return
    }
    const message = JSON.parse(event.data)
    // The scrollback, if any, follows the first state message at once.
    if (replaying) {
      setTimeout(() => {
        replaying = false
      }, 500)
    }
    if (message.t === 'gone') {
      setState('gone')
      log('This box reached its 15 minutes and was deleted.')
      return
    }
    if (message.t !== 'state') return
    expiresAt = message.expiresAt
    const before = state
    setState(message.state)
    $('facts').textContent =
      `disk ${mb(message.diskBytes)} of ${mb(message.diskQuota)} · ` +
      `memory ${message.memoryMiB} MB · ` +
      `${Math.ceil(message.awakeLeftMs / 1000)} s awake left` +
      (message.snapshotBytes ? ` · snapshot ${mb(message.snapshotBytes)}` : '')
    if (message.state === 'sleeping' && before !== 'sleeping')
      since = performance.now()
    if (message.state === 'waking' && before === 'connecting')
      since = performance.now()
    if (message.state === 'awake' && message.how !== undefined) {
      const how =
        message.how === 'restored'
          ? `restored a ${mb(message.snapshotBytes)} snapshot from SQLite`
          : 'booted Linux'
      const where = message.evicted
        ? '; the Durable Object had left memory and was started again'
        : ''
      log(`Woke in ${elapsed()} ms: ${how}${where}.`)
      sendSize()
    } else if (message.state === 'asleep' && message.slept) {
      log(
        `Asleep in ${elapsed()} ms: memory saved as ${mb(message.snapshotBytes)} in SQLite, ` +
          'kernel stopped. Press a key to wake it.',
      )
    } else if (message.state === 'asleep') {
      log('This box is asleep. Press a key to wake it.')
    }
    if (message.note) log(message.note)
  }
  ws.onclose = () => {
    if (state !== 'gone') setState('disconnected')
    log('The connection closed. Reload to reconnect.')
  }

  setInterval(() => {
    const left = Math.max(0, expiresAt - Date.now())
    const clock = `${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')}`
    $('clock').textContent = `· deleted in ${clock}`
  }, 1000)

  function setState(next) {
    state = next
    $('state').className = `state ${next}`
    $('state').textContent = next
    $('sleep').disabled = next !== 'awake'
  }
}

start().catch((error) => showError(String(error)))
