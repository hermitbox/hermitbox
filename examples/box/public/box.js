// SPDX-License-Identifier: Apache-2.0
/**
 * The box console: the visitor's own Hermitbox computer, its shell filling the tab. A first visit
 * shows what it is and makes the computer on a click; every later visit wakes it straight away
 * and says how long that took and how long it slept. `hermitbox serve PORT COMMAND` and the other
 * verbs are a command inside the computer that prints a private escape (OSC 7701); this page
 * catches it, runs the verb through the Worker, and answers with `[  OK  ]` lines in place of the
 * shell's next prompt.
 *
 * Not for keys: the page talks only to the Worker, which holds the Hermitbox key.
 */

import { agoText, commandLine, splitVerb, took } from './words.js'

const OSC_VERB = 7701
const ESC = '\x1b['
const paint = (code) => (text) => `${ESC}${code}m${text}${ESC}0m`
const green = paint('32')
const red = paint('31')
const dim = paint('90')
const bold = paint('1')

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

const REFUSALS = {
  rate_limited:
    'this address has had enough new computers for now; try again in an hour',
  awake_full:
    'every computer this demo runs at once is in use; reload in a minute',
  kept_full:
    'every computer this demo keeps is taken; one frees when its owner has been away a day',
  turnstile: 'the check that you are a person did not pass; reload to retry',
  no_spare_port:
    'your computer serves its most ports already; stop one with hermitbox stop PORT',
  process_exited: 'the command ended before it answered on its port',
  wait_timeout: 'the command did not answer on its port in time',
}

const $ = (id) => document.getElementById(id)
const now = () => performance.now()

function ok(text, ms) {
  return `[${green('  OK  ')}] ${text}${ms === undefined ? '' : dim(` (${took(ms)})`)}`
}
function waiting(text) {
  return `[${dim(' WAIT ')}] ${text}`
}
function failed(text) {
  return `[${red('FAILED')}] ${text}`
}
function decode(base64) {
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
}

class Refused extends Error {
  constructor(code, message, details) {
    super(REFUSALS[code] ?? message)
    this.code = code
    this.details = details
  }
}

/** How many computers are awake against the cap, or `undefined` if the Worker didn't answer. */
function capacity() {
  return fetch('/api/capacity')
    .then((response) => response.json())
    .catch(() => undefined)
}

/** Resolves once a computer could be woken, asking every 15 s; `waitFirst` when the caller
 * already knows the demo is full. */
async function freePlace(waitFirst) {
  if (!waitFirst) {
    const status = await capacity()
    if (!status || status.awake < status.awakeCap) return
  }
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 15 * 1000))
    const status = await capacity()
    if (status && status.awake < status.awakeCap) return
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
function personCheck(sitekey, asked) {
  return new Promise((resolve, reject) => {
    window.boxTurnstileLoaded = () =>
      window.turnstile.render('#human-check', {
        sitekey,
        appearance: 'interaction-only',
        callback: resolve,
        'before-interactive-callback': asked,
        'error-callback': () =>
          reject(new Error('the person check failed; reload to retry')),
      })
    const script = document.createElement('script')
    script.src =
      'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=boxTurnstileLoaded'
    script.async = true
    script.onerror = () =>
      reject(new Error('the person check did not load; reload to retry'))
    document.head.append(script)
  })
}

/** What the page knows of the computer, as the Worker last said. */
let computer = null

function event(text) {
  $('event').textContent = text
}

function render() {
  if (!computer) return
  const asleep = computer.state !== 'running'
  $('state').textContent = asleep ? 'asleep' : 'awake'
  $('term').classList.toggle('asleep', asleep)
  $('hint').hidden = false
  const ports = $('ports')
  ports.replaceChildren(
    ...computer.served.flatMap((served, i) => {
      const link = document.createElement('a')
      link.className = 'port'
      link.href = served.url
      link.target = '_blank'
      link.rel = 'noopener'
      link.textContent = `:${served.port}`
      return i ? [' ', link] : [link]
    }),
  )
  const ends = new Date(computer.endsAt)
  $('kept').textContent =
    `kept until ${ends.toLocaleDateString([], { weekday: 'short' })} ${ends.toTimeString().slice(0, 5)}`
}

function showWake(ms, asleepMs) {
  $('wake').textContent =
    asleepMs == null
      ? `woke in ${took(ms)}`
      : `woke in ${took(ms)} after ${agoText(asleepMs)} asleep`
}

/** The terminal: one socket to the Worker, which carries the computer's shell. */
class Console {
  constructor() {
    this.closed = false
    this.pending = []
    this.keys = 0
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
    this.term.loadAddon(new window.WebLinksAddon.WebLinksAddon())
    this.term.open($('term'))
    this.term.parser.registerOscHandler(OSC_VERB, (data) => {
      this.verb(data)
      return true
    })
    this.term.onData((data) => {
      this.keys += 1
      this.send({ type: 'stdin', data })
    })
    this.term.onResize(({ cols, rows }) =>
      this.send({ type: 'resize', cols, rows }),
    )
    addEventListener('resize', () => this.fitTerminal())
    this.fitTerminal()
  }

  fitTerminal() {
    try {
      this.fit.fit()
    } catch {
      // Not laid out yet; the next resize fits it.
    }
  }

  line(text = '') {
    if (this.typing !== undefined && this.keys !== this.typing) {
      this.term.write('\r\n')
      this.typing = this.keys
    }
    this.term.write(`${text}\r\n`)
  }

  send(frame) {
    if (this.socket?.readyState === WebSocket.OPEN)
      this.socket.send(JSON.stringify(frame))
    else this.pending.push(frame)
  }

  /** The socket to the Worker; a close tries again unless this page was replaced or the
   * computer deleted. Resolves once a socket has opened. */
  connect() {
    this.opened ??= new Promise((resolve) => {
      this.markOpen = resolve
    })
    this.open()
    return this.opened
  }

  open() {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
    const socket = new WebSocket(`${scheme}://${location.host}/api/terminal`)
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
      else if (frame.type === 'box') this.told(frame)
    })
    socket.addEventListener('close', () => {
      if (!this.closed) setTimeout(() => this.open(), 1000)
    })
  }

  told(frame) {
    if (frame.event === 'enter') this.term.write('\x1b[1A')
    if (frame.event === 'waking') {
      this.line(waiting('Waking your computer'))
      event('waking your computer…')
    }
    if (frame.event === 'woke') {
      computer.state = 'running'
      computer.asleepSince = null
      render()
      showWake(frame.ms, frame.asleepMs)
      const how =
        frame.tier === 'resumed'
          ? 'resumed with its memory'
          : frame.tier === 'booted'
            ? 'started from its files'
            : 'running'
      const slept =
        frame.asleepMs == null ? '' : ` after ${agoText(frame.asleepMs)} asleep`
      this.line(ok(`Woke your computer${slept}: ${how}`, frame.ms))
      if (computer.served.length)
        this.line(
          dim(
            `served again: ${computer.served.map((served) => served.port).join(', ')}`,
          ),
        )
      event('')
    }
    if (frame.event === 'awake') {
      const wasAsleep = computer.state !== 'running'
      computer.state = 'running'
      computer.asleepSince = null
      render()
      if (frame.byUrl) {
        this.line(
          dim('A visit to its URL woke your computer while you were away.'),
        )
        event('woken by a visit to its URL')
      } else if (wasAsleep) event('your computer is awake')
    }
    if (frame.event === 'slept') {
      computer.state = 'sleeping'
      render()
    }
    if (frame.event === 'full') this.waitForRoom(frame.details)
    if (frame.event === 'error') {
      this.line(failed(frame.message))
      event(frame.message)
    }
    if (frame.event === 'closed') this.closed = true
    if (frame.event === 'replaced') {
      this.closed = true
      this.line(
        dim(
          '[this computer opened in another tab; reload here to take it back]',
        ),
      )
    }
  }

  /** Every computer the demo runs at once is awake: say so, then ask again every 15 s. */
  async waitForRoom(details) {
    if (this.waiting) return
    this.waiting = true
    this.line(
      waiting(
        `All ${details?.awakeCap ?? ''} computers this demo runs at once are in use. Yours is kept; this page opens it when one is free.`,
      ),
    )
    event('waiting for a free place…')
    await freePlace(true)
    this.waiting = false
    this.send({ type: 'open' })
  }

  clearPrompt() {
    this.term.write('\r\x1b[2K')
  }

  settle() {
    return new Promise((resolve) => {
      this.term.write('', () => setTimeout(resolve, 60))
    })
  }

  /** A typed `hermitbox …` command. Its lines replace the prompt the shell printed after it, and
   * a fresh prompt follows them, unless the computer went to sleep or was deleted, or the visitor
   * typed meanwhile. */
  async verb(data) {
    const { cwd, name, args } = splitVerb(data)
    const run = Object.hasOwn(VERBS, name) ? VERBS[name] : undefined
    await this.settle()
    this.clearPrompt()
    const keys = this.keys
    this.typing = keys
    let quiet = false
    try {
      if (!run)
        throw new Error(`hermitbox: no verb called ${name}; try hermitbox help`)
      quiet = (await run(this, args, cwd)) === QUIET
    } catch (error) {
      this.line(failed(error.message))
      if (error.details?.printed) {
        this.line(dim('it printed:'))
        for (const printed of error.details.printed.split('\n'))
          this.line(dim(`  ${printed}`))
      }
      event(error.message)
    }
    this.typing = undefined
    if (quiet) return
    if (this.keys === keys) this.send({ type: 'prompt' })
    else this.line(dim('(what you typed is still on the line: Enter runs it)'))
  }
}

const QUIET = Symbol('quiet')

const VERBS = {
  help(view) {
    for (const [usage, what] of [
      [
        'serve PORT COMMAND',
        'run COMMAND and give PORT a URL; kept across sleeps',
      ],
      ["serve PORT 'A && B'", 'one quoted argument runs as a shell line'],
      ['serve PORT', 'give PORT a URL now, for something you run yourself'],
      ['ports', 'the ports you serve and their URLs'],
      ['stop PORT', 'stop serving PORT'],
      ['sleep', 'put your computer to sleep now; any key wakes it'],
      ['delete', 'delete your computer and everything in it'],
      ['about', 'what this is, its source and licences'],
    ])
      view.line(`  hermitbox ${usage.padEnd(20)} ${dim(what)}`)
    view.line(
      dim('  pip install --user and npm install -g put programs on your PATH'),
    )
  },

  about(view) {
    view.line('hermitbox box: your own Hermitbox computer, kept across visits.')
    view.line(
      `source ${dim('https://github.com/hermitbox/hermitbox/tree/main/examples/box')}`,
    )
    view.line(
      `licences ${dim('Hermitbox AGPL-3.0-only, this example Apache-2.0, xterm.js MIT')}`,
    )
  },

  async serve(view, args, cwd) {
    const [port, ...words] = args
    const command = commandLine(words)
    if (!port)
      throw new Error(
        'hermitbox serve PORT COMMAND, such as hermitbox serve 8000 python3 -m http.server 8000',
      )
    event(`serving ${port}…`)
    if (command.length)
      view.line(
        dim(`starting ${command} and waiting for it to answer on ${port}`),
      )
    const result = await call('serve', {
      port,
      command,
      cwd,
    })
    computer = result.computer
    render()
    view.line(ok(`Port ${result.port}: ${bold(result.url)}`, result.ms))
    view.line(
      dim(
        result.command
          ? 'kept: a visit to this URL wakes your computer, and the command starts again with it'
          : 'nothing kept: it answers while something listens on this port',
      ),
    )
    event(`serving ${result.port}`)
  },

  ports(view) {
    if (!computer.served.length) {
      view.line(
        dim(
          'no ports served yet: hermitbox serve 8000 python3 -m http.server 8000',
        ),
      )
      return
    }
    for (const served of computer.served)
      view.line(
        `  ${String(served.port).padEnd(6)} ${served.url}  ${dim(served.command ?? '(served at once, nothing kept)')}`,
      )
  },

  async stop(view, args) {
    const [port] = args
    if (!port) throw new Error('hermitbox stop PORT')
    const result = await call('unserve', { port })
    computer = result.computer
    render()
    view.line(ok(`Stopped serving ${result.port}`, result.ms))
  },

  async sleep(view) {
    const result = await call('sleep')
    computer = { ...computer, ...result }
    render()
    const kept =
      result.tier === 'suspended' ? 'memory and processes kept' : 'files kept'
    view.line(ok(`Your computer is asleep, ${kept}`, result.ms))
    view.line(dim('press any key to wake it'))
    event(`asleep in ${took(result.ms)}`)
    return QUIET
  },

  async delete(view, args) {
    if (args[0] !== '--yes') {
      view.line('This deletes your computer and everything in it, for good.')
      view.line(`To go ahead: ${bold('hermitbox delete --yes')}`)
      return
    }
    const result = await call('delete')
    view.closed = true
    view.socket?.close()
    view.line(ok('Deleted your computer', result.ms))
    view.line(dim('reload the page for a new one'))
    event('deleted')
    return QUIET
  },
}

/** The first screen: what the visitor gets, the button that makes it, and the same in their own
 * terminal. Nothing is made, and no person check runs, until the click. */
function offer(config) {
  const limits = config.limits
  $('limits').textContent =
    `kept ${agoText(limits.keepS * 1000)} after your last visit, ${agoText(limits.maxAgeS * 1000)} at most`
  $('first').hidden = false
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
    $('get').onclick = () => {
      $('first').hidden = true
      resolve()
    }
  })
}

const TRY =
  'try: pip install cowsay · hermitbox serve 8000 python3 -m http.server 8000 · hermitbox help'

async function boot() {
  const config = await (await fetch('/api/config')).json()
  const state = await fetch('/api/state')
    .then((response) => response.json())
    .catch(() => ({ computer: null }))
  if (state.computer) return resume(state.computer)
  await offer(config)
  const clicked = now()
  const view = new Console()
  try {
    const status = await capacity()
    if (status && status.awake >= status.awakeCap) {
      view.line(
        waiting(
          `All ${status.awakeCap} computers this demo runs at once are in use. This page makes yours when one is free.`,
        ),
      )
      event('waiting for a free place…')
      await freePlace(true)
    }
    event('making your computer…')
    view.line(waiting('Making your computer'))
    const token = await personCheck(config.turnstileSiteKey, () => {
      view.line(waiting('One check that you are a person: bottom right'))
      event('one check that you are a person: bottom right')
    })
    computer = await call('start', { token })
    render()
    $('wake').textContent = `made in ${took(computer.ms)}`
    await view.connect()
    view.line(ok(`Your computer ${computer.id} is ready`, now() - clicked))
    view.line(
      dim(
        `kept ${agoText(config.limits.keepS * 1000)} after your last visit: close the tab and come back`,
      ),
    )
    view.line(dim(TRY))
    view.send({ type: 'open' })
    view.term.focus()
    event(`made in ${took(computer.ms)}`)
  } catch (error) {
    view.line(failed(error.message))
    event(error.message)
  }
}

async function resume(saved) {
  computer = saved
  render()
  const view = new Console()
  view.line(
    ok(
      `Your computer ${computer.id}, made ${agoText(Date.now() - computer.madeAt)} ago`,
    ),
  )
  if (computer.state !== 'running') event('waking your computer…')
  await view.connect()
  view.send({ type: 'open' })
  view.term.focus()
  if (computer.state === 'running') {
    view.line(dim(TRY))
    event('your computer is awake')
  }
}

boot()
