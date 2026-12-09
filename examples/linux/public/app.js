// SPDX-License-Identifier: Apache-2.0
/**
 * The Linux demo's page: a visitor's Linux machine (a Hermitbox sandbox) with its terminal, and
 * a timeline beside it. Each machine's bar has `snapshot` and `sleep`; each snapshot in the
 * timeline has `rewind` (a new machine from it, in its machine's place) and `fork` (machine 2
 * from it, beside machine 1). A key typed into a sleeping machine wakes it, and the wake's time
 * is shown in the terminal, the timeline and the status line.
 *
 * Not for keys: the page talks only to the Worker, which holds the Hermitbox key.
 */

const ESC = '\x1b['
const paint = (code) => (text) => `${ESC}${code}m${text}${ESC}0m`
const green = paint('32')
const red = paint('31')
const dim = paint('90')

const THEME = {
  background: '#0a0a0a',
  foreground: '#d4d4d4',
  cursor: '#ff5a47',
  cursorAccent: '#0a0a0a',
  selectionBackground: '#333333',
  black: '#0a0a0a',
  red: '#ff5a47',
  green: '#4ec96b',
  yellow: '#e0b341',
  blue: '#7aa2f7',
  magenta: '#c49cde',
  cyan: '#6cc4c4',
  white: '#d4d4d4',
  brightBlack: '#6e6e6e',
  brightRed: '#ff7a6b',
  brightGreen: '#6fe08a',
  brightYellow: '#f0cc6a',
  brightBlue: '#9ab8fa',
  brightMagenta: '#d8b8ec',
  brightCyan: '#8ee0e0',
  brightWhite: '#ffffff',
}
const MONO = getComputedStyle(document.documentElement)
  .getPropertyValue('--mono')
  .trim()

const $ = (id) => document.getElementById(id)
const now = () => performance.now()

/** How often a page waiting for room asks whether there is some. */
const WAIT_POLL_MS = 15 * 1000
const HOUR_S = 60 * 60
const DAY_S = 24 * HOUR_S

let limits = {}

function took(ms) {
  return ms < 1000
    ? `${Math.max(1, Math.round(ms))} ms`
    : `${(ms / 1000).toFixed(2)} s`
}
function ok(text, ms) {
  return `[${green('  OK  ')}] ${text}${ms === undefined ? '' : dim(` (${took(ms)})`)}`
}
function failed(text) {
  return `[${red('FAILED')}] ${text}`
}
function clock(at) {
  return new Date(at).toTimeString().slice(0, 8)
}
function event(text) {
  $('event').textContent = text
}
function decode(base64) {
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
}

/** Plain words for the refusals a visitor can meet. */
function refusal(code, message, details) {
  const capacity = details?.capacity ?? limits.running
  switch (code) {
    case 'full':
      return `All ${capacity} machines this demo keeps awake are in use. Yours stays asleep with its files; try again in a minute.`
    case 'rate_limited':
      return 'This address has started enough machines for an hour.'
    case 'busy_day':
      return 'This demo has started all the machines it starts in a day. Come back tomorrow.'
    case 'no_room':
      return 'The server has no room for another machine right now; try again in a minute.'
    case 'turnstile':
      return 'The check that you are a person did not pass; reload to try again.'
    default:
      return message
  }
}

class Refused extends Error {
  constructor(code, message, details) {
    super(refusal(code, message, details))
    this.code = code
    this.details = details
  }
}

async function call(verb, body) {
  const response = await fetch(`/api/${verb}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  const value = await response.json().catch(() => ({}))
  if (!response.ok)
    throw new Refused(
      value.error?.code,
      value.error?.message ?? `${verb} failed (${response.status})`,
      value.error?.details,
    )
  return value
}

/* Turnstile: interaction-only, so it shows only if Cloudflare asks, in a corner. Its script is
   added after its callback exists, so it can never load first and call nothing. */
let turnstileReady
let turnstileWidget
let turnstileWaiting
function personCheck(sitekey) {
  turnstileReady ??= new Promise((resolve, reject) => {
    window.linuxTurnstileLoaded = resolve
    const script = document.createElement('script')
    script.src =
      'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=linuxTurnstileLoaded'
    script.async = true
    script.onerror = () =>
      reject(new Error('The person check did not load; reload to try again.'))
    document.head.append(script)
  })
  return turnstileReady.then(
    () =>
      new Promise((resolve, reject) => {
        turnstileWaiting = { resolve, reject }
        if (turnstileWidget !== undefined) {
          window.turnstile.reset(turnstileWidget)
          return
        }
        turnstileWidget = window.turnstile.render('#human-check', {
          sitekey,
          appearance: 'interaction-only',
          callback: (token) => turnstileWaiting?.resolve(token),
          'before-interactive-callback': () =>
            event('one check that you are a person: bottom right'),
          'error-callback': () =>
            turnstileWaiting?.reject(
              new Error('The person check failed; reload to try again.'),
            ),
        })
      }),
  )
}

/** @type {Map<number, Pane>} */ const panes = new Map()
/** @type {Pane | undefined} */ let active
let state = { machines: [], snapshots: [], entries: [], keepUntil: null }

function layout() {
  $('panes').dataset.count = String(panes.size)
  $('windows').textContent = [...panes.values()]
    .map((pane) => `${pane.slot}:${pane.asleep ? 'asleep' : 'awake'}`)
    .join('  ')
  requestAnimationFrame(() => {
    for (const pane of panes.values()) pane.fitTerminal()
  })
}
addEventListener('resize', layout)

/** One machine: its bar with its verbs, and its terminal. The terminal's socket is the
 * machine's slot, so it carries on across a rewind that puts a new sandbox there. */
class Pane {
  constructor(machine) {
    this.slot = machine.slot
    this.id = machine.id
    this.closed = false
    this.pending = []
    this.el = document.createElement('section')
    this.el.className = 'pane'
    const bar = document.createElement('div')
    bar.className = 'bar'
    this.name = document.createElement('span')
    this.name.className = 'name'
    this.name.textContent = `machine ${this.slot}`
    this.stateEl = document.createElement('span')
    this.stateEl.className = 'state'
    bar.append(
      this.name,
      this.stateEl,
      button('snapshot', () => this.snapshot()),
      button('sleep', () => this.sleep()),
    )
    if (this.slot === 2) bar.append(button('close', () => this.close()))
    const host = document.createElement('div')
    host.className = 'term'
    this.el.append(bar, host)
    const holder = $('panes')
    const after = [...panes.values()].find((pane) => pane.slot > this.slot)
    holder.insertBefore(this.el, after?.el ?? null)
    this.term = new window.Terminal({
      cursorBlink: true,
      fontFamily: MONO,
      fontSize: innerWidth < 640 ? 12 : 13,
      lineHeight: 1.15,
      scrollback: 5000,
      theme: THEME,
    })
    this.fit = new window.FitAddon.FitAddon()
    this.term.loadAddon(this.fit)
    this.term.open(host)
    this.term.onData((data) => this.send({ type: 'stdin', data }))
    this.term.onResize(({ cols, rows }) =>
      this.send({ type: 'resize', cols, rows }),
    )
    this.term.textarea?.addEventListener('focus', () => this.focus())
    host.addEventListener('pointerdown', () => this.focus())
    panes.set(this.slot, this)
    this.update(machine)
    layout()
  }

  update(machine) {
    this.id = machine.id
    this.asleep = machine.state !== 'running'
    this.el.classList.toggle('asleep', this.asleep)
    this.stateEl.textContent = [
      this.asleep ? 'asleep' : 'awake',
      machine.from ? `from ${machine.from}` : '',
    ]
      .filter(Boolean)
      .join(' · ')
    layout()
  }

  focus() {
    if (active === this) return
    active?.el.classList.remove('active')
    active = this
    this.el.classList.add('active')
  }

  fitTerminal() {
    try {
      this.fit.fit()
    } catch {
      // Not laid out yet; the next layout fits it.
    }
  }

  line(text = '') {
    this.term.write(`\r\n${text}\r\n`)
  }

  send(frame) {
    if (this.socket?.readyState === WebSocket.OPEN)
      this.socket.send(JSON.stringify(frame))
    else if (frame.type !== 'resize') this.pending.push(frame)
  }

  /** The terminal's socket to the Worker; a close tries again unless the pane is gone. Resolves
   * once a socket has opened. */
  connect() {
    if (this.opened) return this.opened
    this.opened = new Promise((resolve) => {
      this.markOpen = resolve
    })
    this.open()
    return this.opened
  }

  open() {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
    const socket = new WebSocket(
      `${scheme}://${location.host}/api/terminal?slot=${this.slot}`,
    )
    this.socket = socket
    socket.addEventListener('open', () => {
      this.send({ type: 'resize', cols: this.term.cols, rows: this.term.rows })
      for (const frame of this.pending.splice(0)) this.send(frame)
      this.markOpen?.()
    })
    socket.addEventListener('message', (message) => {
      const frame = JSON.parse(message.data)
      if (frame.type === 'output') this.term.write(decode(frame.bytes))
      else if (frame.type === 'exit')
        this.line(dim('[the shell ended; press a key for another]'))
      else if (frame.type === 'linux') this.told(frame)
    })
    socket.addEventListener('close', () => {
      if (!this.closed && panes.get(this.slot) === this)
        setTimeout(() => this.open(), 1000)
    })
  }

  told(frame) {
    if (frame.event === 'waking') event(`waking machine ${this.slot}…`)
    if (frame.event === 'woke') {
      const how =
        frame.tier === 'resumed'
          ? 'with its memory'
          : frame.tier === 'booted'
            ? 'from its files'
            : ''
      this.term.write(
        `${ok(`machine ${this.slot} woke ${how}`.trim(), frame.ms)}\r\n`,
      )
      event(`machine ${this.slot} woke in ${took(frame.ms)}`)
      refresh()
    }
    if (frame.event === 'slept') {
      this.line(
        dim(`machine ${this.slot} is asleep. Press any key to wake it.`),
      )
      refresh()
    }
    if (frame.event === 'full') {
      this.line(failed(refusal('full', '', { capacity: frame.message })))
      event('every awake machine is in use')
    }
    if (frame.event === 'error') {
      this.line(failed(frame.message))
      event(frame.message)
    }
    if (frame.event === 'replaced') {
      this.closed = true
      if (panes.get(this.slot) === this)
        this.line(
          dim(
            '[this machine opened in another tab; reload here to take it back]',
          ),
        )
    }
  }

  async snapshot() {
    await this.verb('snapshot', { slot: this.slot }, (result) => {
      this.line(ok(`${result.name} saved`, result.ms))
      if (result.restarted) {
        this.term.write(
          dim('The machine restarted for it: your files are as they were.\r\n'),
        )
        this.send({ type: 'open' })
      }
      event(`${result.name} in ${took(result.ms)}`)
    })
  }

  async sleep() {
    await this.verb('sleep', { slot: this.slot }, (result) => {
      if (result.ms) event(`machine ${this.slot} asleep in ${took(result.ms)}`)
    })
  }

  async close() {
    this.closed = true
    await this.verb('close', { slot: this.slot }, () => {
      event(`machine ${this.slot} closed`)
    }).catch(() => {
      this.closed = false
    })
  }

  /** Runs a verb, then shows the visitor's machines and timeline as they now are. */
  async verb(name, body, done) {
    event(`${name}…`)
    try {
      const result = await call(name, body)
      apply(result)
      done(result)
    } catch (error) {
      this.line(failed(error.message))
      event(error.message)
      throw error
    }
  }
}

function button(text, onclick) {
  const el = document.createElement('button')
  el.type = 'button'
  el.className = 'act'
  el.textContent = text
  el.onclick = async () => {
    if (el.getAttribute('aria-busy') === 'true') return
    el.setAttribute('aria-busy', 'true')
    try {
      await onclick()
    } catch {
      // Already shown where it happened.
    } finally {
      el.removeAttribute('aria-busy')
    }
  }
  return el
}

/** A snapshot's rewind: a new machine from it in its machine's place, with a clean terminal. */
async function rewind(snapshot) {
  const pane = panes.get(snapshot.slot)
  event(`rewinding machine ${snapshot.slot} to ${snapshot.name}…`)
  try {
    const result = await call('rewind', { snapshot: snapshot.id })
    apply(result)
    const target = panes.get(result.slot)
    if (!target) return
    if (pane === target) target.term.reset()
    target.term.write(
      `${ok(`machine ${result.slot} is back at ${snapshot.name}`, result.ms)}\r\n`,
    )
    target.send({ type: 'open' })
    target.focus()
    target.term.focus()
    event(`rewound to ${snapshot.name} in ${took(result.ms)}`)
  } catch (error) {
    ;(pane ?? panes.get(1))?.line(failed(error.message))
    event(error.message)
  }
}

/** A snapshot's fork: machine 2 from it, beside machine 1. */
async function fork(snapshot) {
  if (panes.has(2)) {
    event('Two machines are open. Close machine 2 to fork again.')
    return
  }
  event(`forking ${snapshot.name}…`)
  try {
    const result = await call('fork', { snapshot: snapshot.id })
    apply(result)
    const pane = panes.get(2)
    if (!pane) return
    pane.term.write(
      `${ok(`machine 2 forked from ${snapshot.name}`, result.ms)}\r\n`,
    )
    pane.send({ type: 'open' })
    pane.focus()
    pane.term.focus()
    event(`forked ${snapshot.name} in ${took(result.ms)}`)
  } catch (error) {
    panes.get(1)?.line(failed(error.message))
    event(error.message)
  }
}

/** Shows the machines and the timeline from the session's answer. */
function apply(next) {
  state = next
  for (const machine of next.machines) {
    const pane = panes.get(machine.slot)
    if (pane) pane.update(machine)
    else {
      const made = new Pane(machine)
      made.connect()
    }
  }
  for (const [slot, pane] of panes)
    if (!next.machines.some((machine) => machine.slot === slot)) {
      pane.closed = true
      pane.socket?.close()
      pane.el.remove()
      panes.delete(slot)
      if (active === pane) active = undefined
    }
  if (!active) panes.get(1)?.focus()
  renderTimeline()
  layout()
}

async function refresh() {
  const next = await fetch('/api/state')
    .then((response) => response.json())
    .catch(() => undefined)
  if (next?.machines) apply(next)
}

function renderTimeline() {
  const list = $('entries')
  list.replaceChildren()
  const kept = new Map(state.snapshots.map((held) => [held.id, held]))
  for (const entry of state.entries) {
    const item = document.createElement('li')
    item.className = `entry ${entry.kind}`
    const line = document.createElement('div')
    line.className = 'line'
    const at = document.createElement('span')
    at.className = 'at'
    at.textContent = clock(entry.at)
    const text = document.createElement('span')
    text.className = 'text'
    text.textContent =
      entry.kind === 'snapshot'
        ? `${entry.text} of machine ${entry.slot}`
        : entry.text
    line.append(at, text)
    if (entry.ms !== undefined) {
      const ms = document.createElement('span')
      ms.className = 'ms'
      ms.textContent = took(entry.ms)
      line.append(ms)
    }
    item.append(line)
    const snapshot = entry.snapshot && kept.get(entry.snapshot)
    if (snapshot) {
      const acts = document.createElement('div')
      acts.className = 'acts'
      acts.append(
        button('rewind', () => rewind(snapshot)),
        button('fork', () => fork(snapshot)),
      )
      item.append(acts)
    }
    list.append(item)
  }
  list.scrollTop = list.scrollHeight
  $('kept').textContent = state.keepUntil
    ? `kept until ${new Date(state.keepUntil).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`
    : ''
}

/** Waits until a machine can be awake, saying so. */
async function waitForRoom(details) {
  for (;;) {
    event(refusal('full', '', details))
    await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS))
    const status = await fetch('/api/capacity')
      .then((response) => response.json())
      .catch(() => undefined)
    if (status && status.awake < status.capacity) return
  }
}

/** The first screen: what the visitor gets, the button, and the same in their own terminal.
 * Nothing is made, and no person check runs, until the click. */
function offer(config) {
  const hours = Math.round(config.limits.keepS / HOUR_S)
  const days = Math.round(config.limits.maxAgeS / DAY_S)
  $('limits').textContent = `yours for ${hours} h after your last visit`
  $('how-limits').textContent =
    `Each machine has ${config.limits.memoryMb} MB of memory, ${config.limits.cpuMillis / 1000} CPU, ${config.limits.pidsLimit} processes and no network, and keeps your last ${config.limits.snapshots} snapshots. It sleeps after ${config.limits.idleMinutes} minutes without a key. Everything is deleted ${hours} hours after your last visit, or ${days} days after you start, whichever comes first.`
  $('first').hidden = false
  // The wake time is the median of the latest wakes here, measured key to open terminal.
  fetch('/api/capacity')
    .then((response) => response.json())
    .then((status) => {
      if (status.wakeMs) $('wake-time').textContent = took(status.wakeMs)
    })
    .catch(() => undefined)
  $('copy-cli').onclick = async () => {
    const lines = [...document.querySelectorAll('.cli code')]
      .map((code) => code.textContent)
      .join('\n')
    await navigator.clipboard.writeText(lines).catch(() => undefined)
    $('copy-cli').textContent = 'copied'
  }
  $('how-link').onclick = (click) => {
    click.preventDefault()
    $('how').hidden = false
    $('how').scrollIntoView({ behavior: 'smooth' })
  }
  return new Promise((resolve) => {
    $('start').onclick = () => {
      $('first').hidden = true
      resolve()
    }
  })
}

function hint(pane) {
  pane.term.write(
    `${dim('try: echo hello > note.txt, then snapshot. rm note.txt, then rewind.')}\r\n`,
  )
}

async function begin(config) {
  await offer(config)
  $('console').hidden = false
  const clicked = now()
  event('starting your machine…')
  try {
    let started
    for (;;) {
      const token = await personCheck(config.turnstileSiteKey)
      try {
        started = await call('start', { token })
        break
      } catch (error) {
        if (error.code !== 'full') throw error
        await waitForRoom(error.details)
      }
    }
    apply(started)
    const pane = panes.get(1)
    await pane.connect()
    pane.term.write(
      `${ok('machine 1 started, a Hermitbox sandbox', now() - clicked)}\r\n`,
    )
    hint(pane)
    pane.send({ type: 'open' })
    pane.term.focus()
    event(`started in ${took(now() - clicked)}`)
  } catch (error) {
    event(error.message)
    const note = document.createElement('li')
    note.className = 'entry'
    note.textContent = error.message
    $('entries').append(note)
  }
}

/** A visitor back: their machines as they left them, asleep until a key wakes one. */
async function resume(found) {
  $('console').hidden = false
  apply(found)
  for (const pane of panes.values()) {
    await pane.connect()
    if (pane.asleep) {
      pane.term.write(
        `${dim(`machine ${pane.slot} is asleep, as you left it. Press any key to wake it.`)}\r\n`,
      )
    } else pane.send({ type: 'open' })
  }
  panes.get(1)?.term.focus()
  event('welcome back')
}

async function boot() {
  const config = await (await fetch('/api/config')).json()
  limits = config.limits
  $('reset').onclick = async () => {
    if (!confirm('Delete your machines and all their snapshots?')) return
    await call('reset').catch(() => undefined)
    location.reload()
  }
  const found = await fetch('/api/state')
    .then((response) => response.json())
    .catch(() => undefined)
  if (found?.machines?.length) return resume(found)
  return begin(config)
}

boot()
