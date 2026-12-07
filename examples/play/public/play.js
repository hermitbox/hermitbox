// SPDX-License-Identifier: Apache-2.0
/**
 * The playground console: a real Hermitbox sandbox's shell filling the tab, opened the moment
 * the page loads, after a boot log of what Hermitbox did and how long each step took. Hermitbox's
 * verbs are a command inside the sandbox, `hermitbox` (or `hb`): it prints a private escape
 * (OSC 7701) that this page catches, runs through the playground's Worker, and answers with
 * `[  OK  ]` lines and the API's times in place of the shell's next prompt. A fork splits the screen
 * tmux-style, with the second sandbox live beside the first.
 *
 * Not for keys: the page talks only to the Worker, which holds the Hermitbox key.
 */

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

/** What each tier is, in the docs' words (docs/concepts/isolation.md). */
const TIERS = [
  ['process', "confined processes on the host's kernel"],
  ['wasm', 'WebAssembly in a virtual kernel'],
  ['container', "namespaces and cgroups on the host's kernel"],
  ['gvisor', "the container's settings under gVisor's user-space kernel"],
  ['vm', 'a Firecracker virtual machine with its own kernel'],
]

const REFUSALS = {
  full: 'every playground sandbox is in use; one frees within 15 minutes',
  rate_limited: 'this address has started enough sandboxes for now',
  session_full: 'this session already holds two sandboxes; delete one first',
  turnstile: 'the check that you are a person did not pass; reload to retry',
}

const $ = (id) => document.getElementById(id)
const now = () => performance.now()

function took(ms) {
  return ms < 1000
    ? `${Math.max(1, Math.round(ms))} ms`
    : `${(ms / 1000).toFixed(2)} s`
}
function ok(text, ms) {
  return `[${green('  OK  ')}] ${text}${ms === undefined ? '' : dim(` (${took(ms)})`)}`
}
function waiting(text) {
  return `[${dim(' WAIT ')}] ${text}`
}
function failed(text) {
  return `[${red('FAILED')}] ${text}`
}
/** A size in KiB below a MiB, so a snapshot of a few files does not read as 0.0 MiB. */
function size(bytes) {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KiB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}
function short(id) {
  return id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id
}
function decode(base64) {
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
}

/** A refused call: its code picks a plain reason, else the API's own message is shown. */
class Refused extends Error {
  constructor(code, message, details) {
    super(
      REFUSALS[code] ?? [message, explain(details)].filter(Boolean).join(': '),
    )
    this.code = code
    this.details = details
  }
}

/** The API's `details`, in its own words: each field and what is wrong with it. */
function explain(details) {
  if (details == null) return ''
  const items = Array.isArray(details) ? details : [details]
  return items
    .map((item) =>
      typeof item === 'object' && item !== null
        ? [item.field, item.problem ?? item.message]
            .filter(Boolean)
            .join(' ') || JSON.stringify(item)
        : String(item),
    )
    .join('; ')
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
function personCheck(sitekey) {
  turnstileReady ??= new Promise((resolve, reject) => {
    window.playTurnstileLoaded = resolve
    const script = document.createElement('script')
    script.src =
      'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=playTurnstileLoaded'
    script.async = true
    script.onerror = () =>
      reject(new Error('the person check did not load; reload to retry'))
    document.head.append(script)
  })
  // A token is good for one start: a second check (a retry after a full playground) resets the
  // one widget rather than rendering another.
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
          'error-callback': () =>
            turnstileWaiting?.reject(
              new Error('the person check failed; reload to retry'),
            ),
        })
      }),
  )
}
let turnstileWidget
let turnstileWaiting

/** A clock time, HH:MM. */
function clock(at) {
  return new Date(at).toTimeString().slice(0, 5)
}

/** How often a page waiting for a free slot asks whether one is free. */
const WAIT_POLL_MS = 15 * 1000

/** Waits until the playground has a free slot, saying on `pane` how long it may take. */
async function waitForSlot(pane, details) {
  const capacity = details?.capacity ?? '?'
  const longest = Date.now() + (details?.retryAfterS ?? 60) * 1000
  pane.line(
    waiting(
      `All ${capacity} playground sandboxes are in use. Each lives at most 15 minutes, so one frees by ${clock(longest)} at the latest.`,
    ),
  )
  pane.line(
    dim('This page waits and starts yours when a slot frees; keep it open.'),
  )
  for (;;) {
    const left = Math.max(0, Math.ceil((longest - Date.now()) / 60000))
    event(`waiting for a free sandbox (at most ${left} min)…`)
    await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS))
    const status = await fetch('/api/capacity')
      .then((response) => response.json())
      .catch(() => undefined)
    if (status && status.running < status.capacity) return
  }
}

/** @type {Pane[]} */ const panes = []
/** Tiers the host refused this visit, and its words, so a retry costs no snapshot. */
const refusedTiers = new Map()
/** @type {Pane | undefined} */ let active
let expiresAt = null
let machine = ''

function event(text) {
  $('event').textContent = text
}

function renderStatus() {
  $('panes').dataset.count = String(panes.length)
  $('windows').textContent = panes
    .map(
      (pane, i) =>
        `${i + 1}:${short(pane.id)}${pane === active ? '*' : ''}${pane.state === 'sleeping' ? ' zz' : ''}`,
    )
    .join('  ')
  $('machine').textContent = [machine, active?.about?.isolation]
    .filter(Boolean)
    .join(' · ')
}

function renderClock() {
  if (!expiresAt) return
  const left = Math.max(0, expiresAt - Date.now())
  const minutes = Math.floor(left / 60000)
  const seconds = Math.floor((left % 60000) / 1000)
  $('left').textContent = `${minutes}:${String(seconds).padStart(2, '0')} left`
}
setInterval(renderClock, 1000)

function layout() {
  renderStatus()
  requestAnimationFrame(() => {
    for (const pane of panes) pane.fitTerminal()
  })
}
addEventListener('resize', layout)

/** One sandbox and its terminal. */
class Pane {
  constructor(box) {
    this.id = box.id
    this.state = box.state
    this.about = box.about
    this.closed = false
    /** Frames waiting for the socket to (re)open. */
    this.pending = []
    /** Keys the visitor has typed, so a late verb never submits their unfinished line. */
    this.keys = 0
    this.el = document.createElement('section')
    this.el.className = 'pane'
    this.label = document.createElement('span')
    this.label.className = 'label'
    const host = document.createElement('div')
    host.className = 'term'
    this.el.append(this.label, host)
    $('panes').append(this.el)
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
    this.term.textarea?.addEventListener('focus', () => this.focus())
    host.addEventListener('pointerdown', () => this.focus())
    panes.push(this)
    this.setLabel()
    layout()
  }

  setLabel() {
    this.label.textContent = [short(this.id), this.about?.isolation]
      .filter(Boolean)
      .join(' · ')
  }

  setState(state) {
    this.state = state
    this.el.classList.toggle('asleep', state === 'sleeping')
    renderStatus()
  }

  focus() {
    if (active === this) return
    active?.el.classList.remove('active')
    active = this
    this.el.classList.add('active')
    renderStatus()
  }

  fitTerminal() {
    try {
      this.fit.fit()
    } catch {
      // Not laid out yet; the next layout fits it.
    }
  }

  line(text = '') {
    // While a verb runs, a line the visitor started typing ends before the verb's output.
    if (this.typing !== undefined && this.keys !== this.typing) {
      this.term.write('\r\n')
      this.typing = this.keys
    }
    this.term.write(`${text}\r\n`)
  }

  /** Sends a frame to the sandbox's terminal, holding it while the socket reconnects so no
   * key is lost. */
  send(frame) {
    if (this.socket?.readyState === WebSocket.OPEN)
      this.socket.send(JSON.stringify(frame))
    else this.pending.push(frame)
  }

  /** The terminal's socket to the Worker. The shell opens on the first key it sends. Resolves
   * once a socket has opened, however many tries that took. */
  connect() {
    this.opened ??= new Promise((resolve) => {
      this.markOpen = resolve
    })
    this.open()
    return this.opened
  }

  /** One try at the socket; a close (before or after it opened) tries again, unless the pane
   * is gone. */
  open() {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
    const socket = new WebSocket(
      `${scheme}://${location.host}/api/terminal?box=${encodeURIComponent(this.id)}`,
    )
    this.socket = socket
    socket.addEventListener('open', () => {
      this.send({
        type: 'resize',
        cols: this.term.cols,
        rows: this.term.rows,
      })
      for (const frame of this.pending.splice(0)) this.send(frame)
      this.markOpen?.()
    })
    socket.addEventListener('message', (message) => {
      const frame = JSON.parse(message.data)
      if (frame.type === 'output') {
        this.term.write(decode(frame.bytes))
      } else if (frame.type === 'exit')
        this.line(dim('[the shell ended; press a key for another]'))
      else if (frame.type === 'play') this.played(frame)
    })
    socket.addEventListener('close', (closed) => {
      console.debug('terminal socket closed', this.id, closed.code)
      if (!this.closed && panes.includes(this))
        setTimeout(() => this.open(), 1000)
    })
  }

  played(frame) {
    // The verb's last line ended with a newline, and the shell answers the Enter with another:
    // one line up, so no blank line comes before the fresh prompt.
    if (frame.event === 'enter') this.term.write('\x1b[1A')
    if (frame.event === 'waking') event(`waking ${short(this.id)}…`)
    if (frame.event === 'woke') {
      this.setState('running')
      const how =
        frame.tier === 'resumed'
          ? 'resumed with its memory'
          : frame.tier === 'booted'
            ? 'booted from its files'
            : 'running'
      this.line(ok(`Woke ${this.id}: ${how}`, frame.ms))
      event(`woke ${short(this.id)} in ${took(frame.ms)}`)
    }
    if (frame.event === 'error') this.line(failed(frame.message))
    if (frame.event === 'closed') this.closed = true
    if (frame.event === 'replaced') {
      this.closed = true
      this.line(
        dim(
          '[this terminal opened in another tab; reload here to take it back]',
        ),
      )
    }
  }

  /** Clears the prompt the shell printed when the `hermitbox` command returned. */
  clearPrompt() {
    this.term.write('\r\x1b[2K')
  }

  /** Asks for a fresh prompt below a verb's late result. The session sends an Enter to an open
   * shell, or opens the shell again when a snapshot ended it (it prints its own prompt). */
  prompt() {
    this.send({ type: 'prompt' })
  }

  /** Resolves once the terminal has drawn what it already received (the command's escape
   * usually arrives with the prompt after it), and a moment more for a prompt sent apart. A
   * prompt later still only means one extra prompt line. */
  settle() {
    return new Promise((resolve) => {
      this.term.write('', () => setTimeout(resolve, 60))
    })
  }

  /** A typed `hermitbox …` command, as the sandbox printed it. Its lines replace the prompt
   * the shell printed when the command returned, and a fresh prompt follows them, except after
   * `sleep` (the next key wakes it), `delete` (the pane goes), or when the visitor has typed
   * meanwhile. */
  async verb(text) {
    const [name = 'help', ...args] = text.trim().split(/\s+/)
    const run = Object.hasOwn(VERBS, name) ? VERBS[name] : undefined
    await this.settle()
    this.clearPrompt()
    const keys = this.keys
    this.typing = keys
    let quiet = false
    try {
      if (!run)
        throw new Error(`hermitbox: no verb called ${name}; try hermitbox help`)
      quiet = (await run(this, args)) === QUIET
    } catch (error) {
      this.line(failed(error.message))
      event(error.message)
    }
    this.typing = undefined
    if (quiet) return
    // A fresh prompt only when the shell's line is still empty: an Enter sent over what the
    // visitor typed meanwhile would run it for them.
    if (this.keys === keys) this.prompt()
    else this.line(dim('(what you typed is still on the line: Enter runs it)'))
  }
}

/** A verb's answer meaning: no new prompt, the shell is gone or asleep. */
const QUIET = Symbol('quiet')

function flag(args, name) {
  const at = args.indexOf(`--${name}`)
  if (at >= 0) return args[at + 1]
  const inline = args.find((arg) => arg.startsWith(`--${name}=`))
  return inline?.slice(name.length + 3)
}

const VERBS = {
  help(pane) {
    for (const [usage, what] of [
      ['sleep', 'stop using CPU; the next key wakes it'],
      ['snapshot', 'save the sandbox as it is now'],
      ['snapshots', "list this sandbox's snapshots"],
      [
        'fork [--isolation TIER]',
        'snapshot, then a second sandbox beside this one',
      ],
      ['tiers', 'the isolation tiers, and how to ask for one'],
      ['stats', 'CPU, memory and processes against the limits'],
      ['delete', 'delete this sandbox'],
      ['about', 'what this is, its source and licences'],
    ])
      pane.line(`  hermitbox ${usage.padEnd(24)} ${dim(what)}`)
  },

  about(pane) {
    pane.line(
      'hermitbox play: Hermitbox sandboxes on a Hermitbox server, from this page.',
    )
    pane.line(
      `source ${dim('https://github.com/hermitbox/hermitbox/tree/main/examples/play')}`,
    )
    pane.line(
      `licences ${dim('Hermitbox AGPL-3.0-only, this example Apache-2.0, xterm.js MIT')}`,
    )
  },

  async sleep(pane) {
    const result = await call('sleep', { box: pane.id })
    pane.setState('sleeping')
    // What the sleep answer reports, never what the guarantees allow.
    const kept =
      result.tier === 'suspended'
        ? 'suspended, memory and processes kept'
        : result.tier === 'stopped'
          ? 'stopped, its files kept'
          : 'asleep'
    pane.line(ok(`Slept ${pane.id}: ${kept}`, result.ms))
    pane.line(dim('press any key to wake it'))
    event(`slept ${short(pane.id)} in ${took(result.ms)}`)
    return QUIET
  },

  async snapshot(pane) {
    pane.line(dim('snapshotting: the sandbox restarts to copy its data whole'))
    const result = await call('snapshot', { box: pane.id })
    pane.line(
      ok(
        `Snapshot ${result.snapshot} saved${result.sizeBytes > 0 ? `, ${size(result.sizeBytes)}` : ''}`,
        result.ms,
      ),
    )
    event(`snapshot in ${took(result.ms)}`)
  },

  async snapshots(pane) {
    const result = await call('snapshots', { box: pane.id })
    if (!result.snapshots.length)
      pane.line(dim('no snapshots yet: hermitbox snapshot'))
    for (const snapshot of result.snapshots)
      pane.line(
        [
          `  ${snapshot.id}`,
          snapshot.sizeBytes > 0 ? size(snapshot.sizeBytes) : '',
          snapshot.at
            ? dim(new Date(snapshot.at).toTimeString().slice(0, 8))
            : '',
        ]
          .filter(Boolean)
          .join('  '),
      )
    pane.line(ok(`Listed ${result.snapshots.length} snapshot(s)`, result.ms))
  },

  async fork(pane, args) {
    const isolation = flag(args, 'isolation')
    if (panes.length >= 2) throw new Refused('session_full')
    // A tier the host already refused is refused again without a snapshot that restarts this.
    const before = refusedTiers.get(isolation)
    if (isolation && before)
      throw new Error(`${before} (as the host said before)`)
    event(`forking ${short(pane.id)}${isolation ? ` on ${isolation}` : ''}…`)
    pane.line(dim('forking: a snapshot first, which restarts this sandbox'))
    const result = await call('fork', { box: pane.id, isolation }).catch(
      (error) => {
        // Kept only when the host says it doesn't serve the tier: a full host is temporary.
        if (isolation && error.message.includes(`not ${isolation}`))
          refusedTiers.set(isolation, error.message)
        throw error
      },
    )
    const box = result.boxes.find((held) => held.id === result.fork)
    pane.line(ok(`Snapshot ${result.snapshot} taken`, result.snapshotMs))
    pane.line(ok('Leased 1 unit', result.leaseMs))
    pane.line(
      ok(
        `Forked ${box.id} on ${box.about?.isolation}${isolation ? ', as asked' : ', the host’s default'}`,
        result.ms,
      ),
    )
    const fork = new Pane(box)
    fork.line(
      ok(`Forked from ${pane.id} on ${box.about?.isolation}`, result.ms),
    )
    fork.line(guarantees(box.about))
    await fork.connect()
    fork.send({ type: 'open' })
    fork.focus()
    fork.term.focus()
    event(
      `forked into ${short(box.id)} in ${took(result.snapshotMs + result.ms)}`,
    )
  },

  tiers(pane) {
    for (const [tier, what] of TIERS)
      pane.line(
        `  ${tier === pane.about?.isolation ? green('*') : ' '} ${tier.padEnd(10)} ${dim(what)}`,
      )
    pane.line(
      `ask for one: ${bold('hermitbox fork --isolation gvisor')}; the host gives it or says what it lacks`,
    )
  },

  async stats(pane) {
    const result = await call('stats', { box: pane.id })
    const m = result.metrics
    if (!m) {
      pane.line(dim('no usage sample yet; try again in a few seconds'))
      return
    }
    const value = (number, show) => (number == null ? '-' : show(number))
    pane.line(
      `  cpu     ${value(m.cpuSecondsTotal, (n) => `${n.toFixed(2)} s`)} used, limit ${value(m.cpuLimitMillis, (n) => `${n / 1000} cpu`)}`,
    )
    pane.line(
      `  memory  ${value(m.memoryWorkingSetBytes ?? m.memoryBytes, mib)} of ${value(m.memoryLimitBytes, mib)}`,
    )
    pane.line(
      `  pids    ${value(m.pids, String)} of ${value(m.pidsLimit, String)}`,
    )
    pane.line(ok(`Read ${pane.id}'s usage`, result.ms))
  },

  async delete(pane) {
    const result = await call('delete', { box: pane.id })
    pane.closed = true
    pane.socket?.close()
    pane.line(ok(`Deleted ${pane.id}`, result.ms))
    event(`deleted ${short(pane.id)} in ${took(result.ms)}`)
    // The pane goes a moment after the line is read.
    setTimeout(() => removePane(pane), 1200)
    return QUIET
  },
}

function removePane(pane) {
  panes.splice(panes.indexOf(pane), 1)
  pane.el.remove()
  if (active === pane) {
    active = undefined
    panes[0]?.focus()
  }
  layout()
  if (!panes.length) location.reload()
}

function guarantees(about) {
  if (!about) return dim('no description from the host')
  const engine = about.engine
    ? `${about.engine}${about.rootless ? ', rootless' : ''}`
    : 'its engine'
  return ok(
    `Isolation ${about.isolation} on ${engine}: ${about.guarantees.join(' ')}`,
  )
}

/** The first screen: what the visitor gets, the button that starts it, and the same in their own
 * terminal. Nothing is made, and no person check runs, until the click. */
function offer(config) {
  const limits = config.limits
  const minutes = Math.round(limits.lifetimeS / 60)
  $('limits').textContent = `yours for ${minutes} minutes`
  $('how-limits').textContent =
    `Each sandbox has ${limits.memoryMb} MB of memory, ${limits.cpuMillis / 1000} CPU, ${limits.pidsLimit} processes and no network. It is deleted ${minutes} minutes after it starts, or ${Math.max(1, Math.round(limits.abandonS / 60))} minutes after you close this page.`
  $('first').hidden = false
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
  return new Promise((resolve) => {
    $('start').onclick = () => {
      $('first').hidden = true
      resolve()
    }
  })
}

async function boot() {
  const config = await (await fetch('/api/config')).json()
  machine = `${config.limits.memoryMb}M · ${config.limits.cpuMillis / 1000} cpu · no net`
  const state = await call('state').catch(() => ({ boxes: [] }))
  if (state.boxes.length) return resume(state)
  await offer(config)
  const clicked = now()
  const placeholder = new Pane({ id: 'booting', state: 'creating' })
  placeholder.focus()
  try {
    event('starting your sandbox…')
    let started
    for (
      let check = await personCheck(config.turnstileSiteKey);
      ;
      check = await personCheck(config.turnstileSiteKey)
    ) {
      try {
        started = await call('start', { token: check })
        break
      } catch (error) {
        if (error.code !== 'full') throw error
        await waitForSlot(placeholder, error.details)
        placeholder.line(ok('A sandbox is free; starting yours'))
        event('starting your sandbox…')
      }
    }
    const box = started.boxes[0]
    expiresAt = started.expiresAt
    placeholder.id = box.id
    placeholder.state = box.state
    placeholder.about = box.about
    placeholder.setLabel()
    await placeholder.connect()
    placeholder.line(ok(`Your sandbox ${box.id} is running`, now() - clicked))
    placeholder.line(
      dim(
        'try: hermitbox sleep, then any key · hermitbox fork · hermitbox help',
      ),
    )
    placeholder.send({ type: 'open' })
    placeholder.term.focus()
    event(`started ${short(box.id)} in ${took(now() - clicked)}`)
    renderStatus()
    renderClock()
  } catch (error) {
    placeholder.line(failed(error.message))
    event(error.message)
  }
}

async function resume(state) {
  expiresAt = state.expiresAt
  for (const box of state.boxes) {
    const pane = new Pane(box)
    pane.line(
      ok(
        `Reattached sandbox ${box.id}${box.forkOf ? `, forked from ${box.forkOf}` : ''}`,
      ),
    )
    pane.line(guarantees(box.about))
    if (box.state === 'sleeping') {
      pane.setState('sleeping')
      pane.line(dim('it is asleep: press any key to wake it'))
    }
    await pane.connect()
    if (box.state !== 'sleeping') pane.send({ type: 'open' })
  }
  panes[0]?.focus()
  panes[0]?.term.focus()
  event(`reattached ${panes.length} sandbox(es)`)
  renderClock()
}

boot()
