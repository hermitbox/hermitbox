/**
 * The console: one terminal joined to this visitor's machine, a Durable
 * Object running Linux. It finds the visitor's machine again (the address's
 * hash, else this browser's storage) or makes one behind an invisible
 * Turnstile, and prints a systemd-style line for every step it sees finish,
 * timed here: the Worker's clock stands still while it computes, the page's
 * doesn't. Limits are enforced by the Worker and the objects, never here.
 */
const $ = (id) => document.getElementById(id)
const C = {
  ok: '\x1b[32m',
  err: '\x1b[31m',
  warn: '\x1b[33m',
  dim: '\x1b[90m',
  hi: '\x1b[97m',
  off: '\x1b[0m',
}
const ID = /^[0-9a-f]{32}$/
const KEY = 'hermitbox-box'
const encoder = new TextEncoder()
const decoder = new TextDecoder()

let config
let term
let ws
let boxId = ''
let last = {}
let lastAt = 0
let state = 'starting'
let fillText = 'starting'
let lastLine = ''
let col0 = true
let holding = true
let held = []
let reconnecting = false
/** The next frame is the object's scrollback, replayed on connect. */
let replay = false
/** How much of that replay this page never saw (-1: all of it is new). */
let missed = -1
/** Console bytes this page has had, counted as the object counts them. */
let received = 0
/** Replay frames xterm is still rendering; its answers to their queries aren't typing. */
let rendering = 0
let since = 0
let sleepSince = 0
let activity = 0

const now = () => performance.now()
const took = (t) => `${Math.round(now() - t)} ms`
const mib = (b) => `${(b / 1048576).toFixed(1)} MiB`
const short = (b) => `${(b / 1048576).toFixed(1)}M`
const nameOf = (id) => `box-${id.slice(0, 4)}`

function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600)
    return s % 60
      ? `${Math.floor(s / 60)}m ${s % 60}s`
      : `${Math.floor(s / 60)}m`
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h < 48) return m ? `${h}h ${m}m` : `${h}h`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

/** A time of day, with its day when it isn't today. */
function clock(ms) {
  const d = new Date(ms)
  const time = d.toTimeString().slice(0, 5)
  if (d.toDateString() === new Date().toDateString()) return time
  const day = d.toLocaleDateString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  })
  return `${day} ${time}`
}

/** How long a machine lives: a day after its last use, a few days in all. */
function lifetime() {
  const l = config.limits
  return `${span(l.lifetimeMs)} after its last use, ${l.maxAgeDays} days at most`
}

function remember(id) {
  try {
    if (id) localStorage.setItem(KEY, id)
    else localStorage.removeItem(KEY)
  } catch {
    // Storage blocked: the address's hash still finds the machine.
  }
  history.replaceState(null, '', id ? `#${id}` : location.pathname)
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

/** Wraps at spaces to the terminal's width; escapes take no room. */
function wrap(text, indent = 0) {
  const width = Math.max(20, term.cols - 1)
  const visible = (w) => w.replace(/\x1b\[[0-9;]*m/g, '').length
  const lines = []
  let line = ''
  let room = 0
  for (const word of text.split(' ')) {
    const size = visible(word)
    if (line && room + 1 + size > width) {
      lines.push(line)
      line = ' '.repeat(indent) + word
      room = indent + size
    } else {
      line = line ? `${line} ${word}` : word
      room += (room ? 1 : 0) + size
    }
  }
  lines.push(line)
  return lines.join('\r\n')
}

/** One systemd-style line, on a line of its own. */
function log(kind, text, time) {
  const tag = {
    ok: `[${C.ok}  OK  ${C.off}]`,
    fail: `[${C.err}FAILED${C.off}]`,
    warn: `[${C.warn} WARN ${C.off}]`,
    info: `[${C.dim} INFO ${C.off}]`,
  }[kind]
  const t = time ? ` ${C.dim}(${time})${C.off}` : ''
  term.write(`${col0 ? '' : '\r\n'}${wrap(`${tag} ${text}${t}`, 9)}\r\n`)
  col0 = true
  fillText = text
}

/** The shell's current line (its prompt), drawn again after a log line. */
function redraw() {
  if (holding || !lastLine) return
  term.write(lastLine)
  col0 = false
}

function banner() {
  const until = last.expiresAt ? clock(last.expiresAt) : 'it is deleted'
  const lines = [
    `${C.hi}Hermitbox box.${C.off} Linux 7.3.4 inside one Durable Object; its disk is SQLite rows.`,
    `Stop typing for ${span(last.idleMs ?? 20000)} and it sleeps into SQLite. Your next key wakes it.`,
    `Close the tab and come back: same machine until ${until}. Type ${C.hi}hbx help${C.off}.`,
  ]
  term.write(`\r\n${lines.map((l) => wrap(l)).join('\r\n')}\r\n\r\n`)
  col0 = true
}

function release() {
  if (!holding) return
  holding = false
  for (const [bytes, replayed] of held) output(bytes, replayed)
  held = []
}

function output(bytes, replayed = false) {
  if (holding) {
    // Held output from a boot is live (its questions get answers); a replay isn't.
    held.push([bytes, replayed])
    return
  }
  if (replayed) {
    rendering++
    term.write(bytes, () => {
      rendering--
    })
  } else {
    term.write(bytes)
  }
  const text = decoder.decode(bytes, { stream: true })
  const cut = text.lastIndexOf('\n')
  // The prompt asks the terminal where its cursor is; a redraw mustn't ask again.
  lastLine = (cut < 0 ? lastLine + text : text.slice(cut + 1)).replaceAll(
    '\u001b[6n',
    '',
  )
  if (text) col0 = text.endsWith('\n')
}

/** Keys to the machine. The box drops a message over its input limit, so a paste goes in pieces. */
function send(data) {
  if (ws?.readyState !== WebSocket.OPEN) return
  const bytes = encoder.encode(data)
  const most = config.limits.inputBytes
  for (let at = 0; at < bytes.length; at += most) {
    ws.send(bytes.subarray(at, at + most))
  }
}

function turnstileToken() {
  return new Promise((resolve, reject) => {
    const box = $('ts')
    const go = () =>
      window.turnstile.render(box, {
        sitekey: config.siteKey,
        appearance: 'interaction-only',
        callback: resolve,
        'error-callback': () => reject(new Error('the Turnstile check failed')),
        'before-interactive-callback': () => {
          box.classList.add('shown')
          log('info', 'Cloudflare asks for a check: bottom right')
        },
        'after-interactive-callback': () => {
          box.classList.remove('shown')
        },
      })
    const wait = () => (window.turnstile ? go() : setTimeout(wait, 30))
    wait()
  })
}

async function create() {
  let t = now()
  let token
  try {
    token = await turnstileToken()
  } catch (error) {
    log('fail', `${error.message}. Reload to try again.`)
    return setState('gone')
  }
  log('ok', 'Passed Turnstile, invisibly', took(t))
  t = now()
  const answer = await fetch('/api/boxes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  })
  const body = await answer.json()
  if (!answer.ok) {
    log('fail', body.error)
    return setState('gone')
  }
  const l = config.limits
  log(
    'ok',
    `Created Durable Object ${body.name}: 1 cpu, ${l.memoryMiB} MiB, ${mib(l.diskBytes)} of SQLite disk; kept ${lifetime()}`,
    took(t),
  )
  remember(body.id)
  connect(body.id)
}

function connect(id) {
  boxId = id
  $('s-name').textContent = `${nameOf(id)} · yours`
  const t = now()
  // A new machine boots as soon as the object takes the socket: time it from here.
  since = t
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
  ws = new WebSocket(`${scheme}://${location.host}/api/boxes/${id}/terminal`)
  ws.binaryType = 'arraybuffer'
  ws.onopen = () => {
    if (!reconnecting) {
      log('ok', `Opened a hibernatable WebSocket to ${nameOf(id)}`, took(t))
    }
    sendSize()
  }
  ws.onmessage = (event) => {
    if (typeof event.data !== 'string') {
      let bytes = new Uint8Array(event.data)
      if (replay) {
        // After a reconnect, only the tail that came while the socket was down.
        if (missed >= 0)
          bytes = bytes.subarray(Math.max(0, bytes.length - missed))
        replay = false
        missed = -1
        // Held output (the first replay) is rendered by release(), also guarded.
        output(bytes, true)
        return
      }
      received += bytes.length
      output(bytes)
      return
    }
    onMessage(JSON.parse(event.data))
  }
  ws.onclose = () => {
    if (state === 'gone') return
    reconnecting = true
    setState('offline')
    fillText = 'connection lost; reconnecting'
    setTimeout(() => retry(id), 1500)
  }
}

function expired() {
  log(
    'fail',
    `${nameOf(boxId)} has ended (machines are kept ${lifetime()}); it and its SQLite rows are deleted. Reload for a new one.`,
  )
  remember('')
  setState('gone')
}

/** Reconnects, unless the machine has expired meanwhile (its gone message lost with the socket).
 * Only the server knows: another tab may have moved the deadline. */
async function retry(id) {
  try {
    const answer = await fetch(`/api/boxes/${id}`)
    if (answer.status === 404) return expired()
  } catch {
    // Still offline: try again shortly.
    return setTimeout(() => retry(id), 3000)
  }
  connect(id)
}

function onMessage(m) {
  if (m.t === 'gone') return expired()
  if (m.t !== 'state') return
  const before = state
  last = m
  lastAt = Date.now()
  // Earlier output is shown once: a reconnect replays only what was missed.
  if (m.hello) {
    if (m.scrollback) {
      replay = true
      missed = reconnecting && !holding ? Math.max(0, m.outEnd - received) : -1
    }
    received = m.outEnd
  }
  setState(m.state)
  if (m.state === 'awake' && m.how) {
    const t = took(since)
    if (m.how === 'booted') {
      log('ok', `Booted Linux 7.3.4 in the object, ${m.memoryMiB} MiB`, t)
    } else {
      const where = m.evicted
        ? 'the object had left memory and was started again'
        : 'the object was still in memory'
      log(
        'ok',
        `Woke on your key: restored ${mib(m.snapshotBytes)} from SQLite; ${where}`,
        t,
      )
      ws.send(JSON.stringify({ t: 'timing', ms: Math.round(now() - since) }))
      redraw()
    }
    activity = Date.now()
  }
  // Whatever way the page got here (first boot, a reconnect, joining a wake),
  // a machine that is up or asleep gets the banner once and its held output.
  if (holding && ['awake', 'asleep', 'sleeping'].includes(m.state)) {
    banner()
    release()
  }
  if (m.state === 'sleeping' && before !== 'sleeping') sleepSince = now()
  if (m.state === 'asleep' && m.slept) {
    log(
      'ok',
      `Slept: ${mib(m.snapshotBytes)} of memory into SQLite, kernel stopped; nothing runs now`,
      sleepSince ? took(sleepSince) : '',
    )
    redraw()
  }
  if (m.note) {
    log(m.awakeLeftMs > 0 ? 'warn' : 'fail', m.note)
    redraw()
  }
  reconnecting = false
}

function sendSize() {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ t: 'resize', cols: term.cols, rows: term.rows }))
  }
}

const TONE = {
  awake: 'ok',
  waking: 'warn',
  sleeping: 'warn',
  gone: 'err',
  offline: 'err',
}

function setState(next) {
  state = next
  const el = $('s-state')
  el.textContent = next
  el.className = `seg ${TONE[next] ?? ''}`
  paint()
}

/** The status line, once a second and on every change. */
function paint() {
  if (!last.awakeMs) return
  const t = Date.now()
  const used =
    last.awakeMs - last.awakeLeftMs + (state === 'awake' ? t - lastAt : 0)
  $('s-awake').textContent =
    `awake ${span(Math.min(used, last.awakeMs))}/${span(last.awakeMs)}`
  $('s-mem').textContent = `${last.memoryMiB}M`
  $('s-snap').textContent = last.snapshotBytes
    ? `snap ${short(last.snapshotBytes)}`
    : 'snap -'
  $('s-name').title = last.expiresAt
    ? `deleted at ${clock(last.expiresAt)}`
    : ''
  let fill = fillText
  if (state === 'awake') {
    fill = `sleeps in ${span(last.idleMs - (t - activity))} unless you type`
  } else if (state === 'asleep') {
    const slept = last.sleptAt ? `asleep ${span(t - last.sleptAt)}` : 'asleep'
    fill = `${slept}, any key wakes it · deleted in ${span(last.expiresAt - t)}`
  }
  $('s-fill').textContent = fill
}

function help() {
  log('info', 'a terminal on a Linux machine that lives in one Durable Object')
  term.write(
    `  ${C.hi}hbx help${C.off}    the machine's own verbs: sleep, stats, about\r\n` +
      `  ${C.hi}any key${C.off}     wakes it when it sleeps; its [  OK  ] line says how long that took\r\n` +
      `  ${C.hi}#new${C.off}        open the page with #new for a fresh machine\r\n`,
  )
  col0 = true
  redraw()
  term.focus()
}

/** Whether this page has a machine: until then the code panel keeps its button. */
let claimed = true

/** The page's real limits, in a few words, for the first screen's last line. */
function limitsLine() {
  const hours = Math.round(config.limits.lifetimeMs / 3600000)
  const days = config.limits.maxAgeDays
  return `yours for ${hours} h after your last visit, ${days} day${days === 1 ? '' : 's'} at most`
}

async function start() {
  const small = matchMedia('(max-width: 640px)').matches
  term = new window.Terminal({
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue(
      '--mono',
    ),
    fontSize: small ? 12 : 13,
    cursorBlink: true,
    scrollback: 2000,
    theme: {
      background: '#0a0a0a',
      foreground: '#d4d4d4',
      cursor: '#ff5a47',
      selectionBackground: '#333333',
      black: '#0a0a0a',
      red: '#ff5a47',
      green: '#4ec96b',
      yellow: '#e0b341',
      brightBlack: '#6e6e6e',
      white: '#d4d4d4',
      brightWhite: '#ffffff',
    },
  })
  const fit = new window.FitAddon.FitAddon()
  term.loadAddon(fit)
  term.open($('term'))
  fit.fit()
  term.focus()
  new ResizeObserver(() => {
    fit.fit()
    sendSize()
  }).observe($('term'))
  $('s-help').onclick = help
  // The code panel: shown before a machine is made, and from the status line after.
  $('s-code').onclick = () => {
    // The button stays until a machine is made, so the panel never strands a first visit.
    $('get').hidden = claimed
    // Shown and scrolled to, unless it is already what the visitor sees.
    const showing = !$('first').hidden && !$('how').hidden
    $('how').hidden = false
    $('first').hidden = showing
    if (!showing) $('how').scrollIntoView({ behavior: 'smooth' })
  }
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
  setInterval(paint, 1000)

  term.onData((data) => {
    // The shell's line editor asks where the cursor is and waits for the
    // answer before it takes the terminal: xterm's live answers go through.
    // Answers to replayed output (rendering) are not typing and are dropped.
    if (ws?.readyState !== WebSocket.OPEN || holding || rendering) return
    if (state === 'asleep' || state === 'new') {
      since = now()
      setState('waking')
    }
    activity = Date.now()
    send(data)
  })

  config = await (await fetch('/api/config')).json()
  const id = recalled()
  if (id) {
    const t = now()
    const answer = await fetch(`/api/boxes/${id}`)
    if (answer.ok) {
      const s = await answer.json()
      const t2 = Date.now()
      const how =
        s.state === 'asleep' && s.sleptAt
          ? `asleep for ${span(t2 - s.sleptAt)}`
          : s.state
      log(
        'ok',
        `Found your machine ${nameOf(id)}: made ${span(t2 - s.createdAt)} ago, ${how}, deleted in ${span(s.expiresAt - t2)}`,
        took(t),
      )
      remember(id)
      return connect(id)
    }
    log(
      'info',
      `${nameOf(id)} is gone (machines are kept ${lifetime()}); get a new one below`,
    )
    remember('')
  }
  claimed = false
  // Nothing is made until the visitor asks for it.
  $('c-mem').textContent = config.limits.memoryMiB
  $('limits').textContent = limitsLine()
  $('first').hidden = false
  $('get').focus()
  await new Promise((resolve) => {
    $('get').onclick = resolve
  })
  $('first').hidden = true
  claimed = true
  term.focus()
  await create()
}

start().catch((error) => {
  if (term) log('fail', String(error))
})
