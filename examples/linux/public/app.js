// SPDX-License-Identifier: Apache-2.0
/**
 * The page: Linux (unkernel, Alpine underneath, set up as Hermitbox Linux) in
 * this tab, one terminal per machine, and Hermitbox's verbs as commands typed
 * in the guest: sleep and wake on a key, snapshot and rewind, fork into a
 * split, share as a link that forks the machine for whoever opens it. The
 * commands are unkernel host commands (`hermitbox`, with shell functions
 * around it), so they run here, in the page, while the guest waits.
 *
 * Not for storing anything: the Worker keeps shared snapshots, the tab keeps
 * the rest only while it is open.
 */

import { setup } from '/guest.js'
import {
  checkSupport,
  createKernel,
  decodeSnapshot,
  encodeSnapshot,
} from '/vendor/unkernel/web.mjs'
import { FitAddon } from '/vendor/xterm/addon-fit.mjs'
import { Terminal } from '/vendor/xterm/xterm.mjs'

/** Guest memory. Fixed, because a snapshot resumes only in a guest of its own size. */
const MEMORY_MIB = 512
/** One CPU: a snapshot resumes only on as many CPUs as it had. */
const CPUS = 1
/** How long a shell waits, in the guest's time, for a restored machine's page to take it over. */
const DETACH_MS = 10 * 60 * 1000
/** The most an encoded snapshot of this guest can take: its memory, plus room for the header. */
const MAX_SNAPSHOT_BYTES = (MEMORY_MIB + 16) * 1024 * 1024
const DISTRO = new URL('/vendor/alpine.erofs', location.origin).href
const LINK = /^\/m\/([a-z0-9]{26})\/?$/
const BROWSERS =
  'Chrome or Edge 137 or later, Firefox 153 or later, or Safari 27 or later'
/** Machines one tab runs side by side: each holds its whole memory. */
const MAX_PANES =
  (navigator.deviceMemory ?? 8) >= 8 &&
  Math.min(screen.width, screen.height) > 500
    ? 4
    : 2
/** Snapshots kept per machine for `rewind`, besides the one taken at boot. */
const KEEP_SNAPSHOTS = 5
/** A hidden tab's machines go to sleep after this long. */
const HIDDEN_SLEEP_MS = 60 * 1000

const ESC = '\x1b['
const paint = (code) => (text) => `${ESC}${code}m${text}${ESC}0m`
const green = paint('32')
const red = paint('31')
const dim = paint('90')
const bold = paint('1')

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
function mib(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}
const now = () => performance.now()
const clock = () => new Date().toTimeString().slice(0, 8)
const $ = (id) => document.getElementById(id)
const encoder = new TextEncoder()

/** @type {{ sitekey: string, maxBytes: number }} */ let config
/** @type {any} */ let pins
/** @type {Pane[]} */ const panes = []
/** @type {Pane | undefined} */ let active
let names = 0

function event(text) {
  $('event').textContent = text
}

function renderStatus() {
  $('panes').dataset.count = String(panes.length)
  $('windows').textContent = panes
    .map(
      (p, i) =>
        `${i + 1}:${p.name}${p === active ? '*' : ''}${p.state === 'asleep' ? ' zz' : ''}`,
    )
    .join('  ')
}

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

/** One machine and its terminal. */
class Pane {
  constructor() {
    this.name = `m${++names}`
    /** @type {'booting' | 'running' | 'asleep' | 'stopped'} */
    this.state = 'booting'
    this.vm = null
    this.pty = null
    this.gen = 0
    /** The machine while it sleeps: its snapshot, encoded. */
    this.sleeping = null
    /** @type {{ name: string, at: string, bytes: Uint8Array }[]} */
    this.snapshots = []
    this.taken = 0
    this.waking = null
    /** A sleep's snapshot while it is being taken; settles once it is kept or has failed. */
    this.dozing = null

    this.el = document.createElement('section')
    this.el.className = 'pane'
    const label = document.createElement('span')
    label.className = 'label'
    this.label = label
    const host = document.createElement('div')
    host.className = 'term'
    this.el.append(label, host)
    $('panes').append(this.el)

    this.term = new Terminal({
      cursorBlink: true,
      fontFamily: MONO,
      fontSize: innerWidth < 640 ? 12 : 13,
      lineHeight: 1.15,
      scrollback: 5000,
      theme: THEME,
      allowProposedApi: false,
    })
    this.fit = new FitAddon()
    this.term.loadAddon(this.fit)
    this.term.open(host)
    this.term.onData((data) => this.input(data))
    this.term.textarea?.addEventListener('focus', () => this.focus())
    host.addEventListener('pointerdown', () => {
      this.focus()
      if (this.state === 'asleep') this.wake('')
    })
    panes.push(this)
    this.setLabel('')
    layout()
  }

  setLabel(note) {
    this.label.textContent = note ? `${this.name} · ${note}` : this.name
  }

  setState(state) {
    this.state = state
    this.el.classList.toggle('asleep', state === 'asleep')
    this.el.dataset.state = state
    renderStatus()
  }

  focus() {
    if (active === this) return
    active?.el.classList.remove('active')
    active = this
    this.el.classList.add('active')
    renderStatus()
  }

  line(text = '') {
    this.term.write(`${text}\r\n`)
  }

  size() {
    return { cols: this.term.cols, rows: this.term.rows }
  }

  input(data) {
    if (this.state === 'asleep') return this.wake(data)
    if (this.state === 'running') this.pty?.write(data).catch(() => {})
  }

  /** The host commands this machine's guest can run. */
  commands() {
    return { hermitbox: (c) => this.command(c) }
  }

  /** `hermitbox <verb>` in the guest. What it returns is the command's stdout. */
  async command(c) {
    const [verb = 'help', ...args] = c.args
    const out = c.stdout.getWriter()
    const say = (text) =>
      out.write(encoder.encode(`${text}\r\n`.replace(/\r?\n/g, '\r\n')))
    try {
      switch (verb) {
        case 'help':
          await say(HELP)
          return 0
        case 'about':
          await say(about())
          return 0
        case 'snapshot':
          await say(await this.snapshot(args[0]))
          return 0
        case 'snapshots':
          await say(this.list())
          return 0
        case 'fork':
          await say(await this.fork())
          return 0
        case 'share':
          return await this.share(say)
        case 'sleep':
          // The guest stops inside this command; the wake ends it (the restored
          // machine's copy of it loses its host and exits quietly).
          out.releaseLock()
          this.sleep()
          return new Promise(() => {})
        case 'rewind':
          if (!this.find(args[0])) {
            await say(
              failed(
                `Rewind: no snapshot called ${args[0]} (snapshots lists them)`,
              ),
            )
            return 1
          }
          out.releaseLock()
          this.rewind(args[0])
          return new Promise(() => {})
        case 'reset':
          out.releaseLock()
          this.reset()
          return new Promise(() => {})
        case 'close':
          out.releaseLock()
          this.close()
          return new Promise(() => {})
        default:
          await say(failed(`hermitbox: no command ${verb}; try help`))
          return 2
      }
    } finally {
      try {
        out.releaseLock()
      } catch {
        // Released above.
      }
    }
  }

  /**
   * Boots a fresh machine, or resumes `snapshot`, writing what each step took
   * (`quiet`: no step lines, for a restore within the tab) and then `note`, a
   * function of the milliseconds it all took.
   */
  async boot({ snapshot, note, quiet = false } = {}) {
    const gen = ++this.gen
    this.setState('booting')
    const started = now()
    let stage = null
    let since = started
    let fetched = 0
    const finish = () => {
      if (!stage) return
      const describe = STAGES[stage.stage]
      // A stage with no line of its own (compile's start) counts toward the next.
      if (describe === null) return
      const text =
        describe?.(stage, snapshot, fetched) ?? `Finished ${stage.stage}`
      if (!quiet) this.line(ok(text, now() - since))
      since = now()
    }
    this.vm = await createKernel({
      distro: DISTRO,
      memoryMiB: MEMORY_MIB,
      cpus: CPUS,
      restore: snapshot,
      commands: this.commands(),
      onProgress: (p) => {
        if (gen !== this.gen || !p?.stage) return
        if (p.stage === 'download')
          fetched = Math.max(fetched, p.total || p.loaded || 0)
        if (stage?.stage === p.stage) {
          stage = p
          return
        }
        finish()
        stage = p
      },
    })
    if (gen !== this.gen) return
    finish()
    // One measurement of the boot, shown in the banner, the status line and the first screen.
    let seconds
    const tty = snapshot?.ttys?.[0]
    if (tty) {
      this.pty = await this.vm.attach(tty, { ...this.size(), replay: false })
      this.pump(this.pty, gen)
      this.prompt(gen)
    } else {
      const t = now()
      const facts = await setup(this.vm)
      if (gen !== this.gen) return
      this.line(ok('Set up Hermitbox Linux', now() - t))
      seconds = ((now() - started) / 1000).toFixed(2)
      this.line()
      this.line(
        `${bold('Hermitbox Linux')} ${dim(`· Alpine ${facts.alpine} · Linux ${facts.kernel}`)}`,
      )
      this.line(`Booted in ${seconds} s, on your own CPU.`)
      this.line(`Type ${bold('help')} to sleep, rewind, fork or share it.`)
      this.line()
      await this.openShell(gen)
      // The machine as it booted, for `rewind boot`, once the shell is idle.
      setTimeout(() => this.checkpoint(gen), 1500)
    }
    this.setState('running')
    seconds ??= ((now() - started) / 1000).toFixed(2)
    event(`${this.name} ${snapshot ? 'resumed' : 'booted'} in ${seconds} s`)
    if (this.name === 'm1' && $('booted').textContent === 'Booting…') {
      $('booted').textContent = snapshot
        ? `Resumed a shared machine in ${seconds} s.`
        : `Booted in ${seconds} s.`
    }
    if (note) this.line(note(now() - started))
    this.term.focus()
  }

  /**
   * A restored shell may have printed its prompt before the page attached;
   * if nothing comes soon after, an empty line asks it for another.
   */
  prompt(gen) {
    const since = this.lastOutput
    setTimeout(() => {
      if (gen === this.gen && this.lastOutput === since)
        this.pty?.write('\n').catch(() => {})
    }, 150)
  }

  async checkpoint(gen) {
    if (gen !== this.gen || this.state !== 'running' || this.find('boot'))
      return
    const snap = await this.vm.snapshot()
    if (gen !== this.gen) return
    this.snapshots.unshift({
      name: 'boot',
      at: clock(),
      bytes: encodeSnapshot(snap),
    })
  }

  async openShell(gen) {
    const session = await this.vm.spawn(undefined, [], {
      user: 'root',
      detachable: true,
      detachTimeout: DETACH_MS,
      ...this.size(),
    })
    if (gen !== this.gen) return
    this.pty = session
    this.pump(session, gen)
  }

  /** Shows the shell's output until it ends; `exit` closes a fork, and reopens the first shell. */
  async pump(session, gen) {
    const reader = session.output.getReader()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        this.lastOutput = now()
        this.term.write(value)
      }
    } catch {
      // The kernel stopped or the session was lost; `ended` says which.
    }
    const ended = await session.ended.catch(() => ({ type: 'lost' }))
    if (gen !== this.gen || !this.vm) return
    if (ended.type === 'exit') {
      if (panes.length > 1) return this.close()
      this.line(dim('[shell exited; starting a new one]'))
      await this.openShell(gen)
    }
  }

  stop() {
    this.gen++
    this.pty = null
    const vm = this.vm
    this.vm = null
    try {
      vm?.stop()
    } catch {
      // Already stopped.
    }
  }

  find(name) {
    if (!name) return this.snapshots.at(-1)
    return this.snapshots.find((s) => s.name === name)
  }

  async snapshot(name) {
    if (name && !/^[\w.-]{1,24}$/.test(name)) {
      return failed('Snapshot: a name is letters, digits, dots and dashes')
    }
    const t = now()
    const snap = await this.vm.snapshot()
    const bytes = encodeSnapshot(snap)
    const entry = { name: name || `s${++this.taken}`, at: clock(), bytes }
    this.snapshots = this.snapshots.filter((s) => s.name !== entry.name)
    this.snapshots.push(entry)
    const extra = this.snapshots.filter((s) => s.name !== 'boot')
    if (extra.length > KEEP_SNAPSHOTS) {
      this.snapshots.splice(this.snapshots.indexOf(extra[0]), 1)
    }
    event(`${this.name}: snapshot ${entry.name}`)
    return `${ok(`Saved snapshot ${bold(entry.name)}: memory, processes and files, ${mib(bytes.byteLength)}`, now() - t)}\r\n${dim(`rewind ${entry.name} comes back to this moment`)}`
  }

  list() {
    if (!this.snapshots.length)
      return dim('no snapshots yet; snapshot takes one')
    return this.snapshots
      .map(
        (s) =>
          `  ${s.name.padEnd(12)} ${s.at}  ${mib(s.bytes.byteLength).padStart(9)}`,
      )
      .join('\r\n')
  }

  async rewind(name) {
    const entry = this.find(name)
    const t = now()
    this.stop()
    this.line()
    await this.boot({
      snapshot: decodeSnapshot(entry.bytes),
      quiet: true,
      note: () =>
        ok(
          `Rewound ${this.name} to ${bold(entry.name)}, taken at ${entry.at}`,
          now() - t,
        ),
    })
  }

  async sleep() {
    if (this.state !== 'running') return
    const t = now()
    this.setState('asleep')
    const vm = this.vm
    this.gen++
    this.pty = null
    let bytes
    let settle
    // The pane says asleep at once, so a key or a returning tab can ask to wake before the
    // snapshot is in: wake waits for this.
    this.dozing = new Promise((resolve) => {
      settle = resolve
    })
    try {
      await vm.snapshot({
        dropCaches: true,
        commit: (snap) => {
          bytes = encodeSnapshot(snap)
        },
      })
      this.vm = null
      this.sleeping = bytes
    } catch (error) {
      this.line(failed(`Sleep: ${error.message}`))
      return this.reset()
    } finally {
      this.dozing = null
      settle()
    }
    this.line()
    this.line(
      ok(
        `Put ${this.name} to sleep: kernel stopped, ${MEMORY_MIB} MiB freed, ${mib(bytes.byteLength)} kept`,
        now() - t,
      ),
    )
    this.line(dim('press any key to wake it'))
    event(`${this.name} asleep · any key wakes it`)
    this.setLabel('asleep')
  }

  wake(data) {
    this.waking ??= (async () => {
      const t = now()
      await this.dozing
      const bytes = this.sleeping
      // The sleep failed, and the pane booted afresh instead.
      if (!bytes) return
      this.sleeping = null
      this.setLabel('')
      await this.boot({
        snapshot: decodeSnapshot(bytes),
        quiet: true,
        note: () =>
          ok(
            `Woke ${this.name} on your key: restored ${mib(bytes.byteLength)}`,
            now() - t,
          ),
      })
      event(`${this.name} woke in ${took(now() - t)}`)
    })()
      .catch((error) => this.line(failed(`Wake: ${error.message}`)))
      .finally(() => {
        this.waking = null
      })
    this.waking.then(() => {
      if (data) this.pty?.write(data).catch(() => {})
    })
  }

  async fork() {
    if (panes.length >= MAX_PANES) {
      return failed(
        `Fork: this tab runs ${MAX_PANES} machines at most; exit one first`,
      )
    }
    const t = now()
    const snap = await this.vm.snapshot()
    const copied = now() - t
    const child = new Pane()
    child.setLabel(`fork of ${this.name}`)
    child.snapshots = this.snapshots.slice()
    child.taken = this.taken
    child.line(
      ok(`Copied ${this.name}'s memory, processes and open shell`, copied),
    )
    const at = clock()
    child
      .boot({
        snapshot: snap,
        quiet: true,
        note: (ms) =>
          `${ok(`Started ${child.name} from the copy`, ms)}\r\n${dim(`${child.name} is ${this.name} as it was at ${at}. From here they are two machines.`)}`,
      })
      .catch((error) => child.line(failed(`Fork: ${error.message}`)))
    event(`${this.name} forked into ${child.name}`)
    return `${ok(`Forked ${this.name} into ${bold(child.name)}, running beside it`, copied)}\r\n${dim('exit in a fork closes it')}`
  }

  async share(say) {
    const t = now()
    let token
    try {
      await say(dim('checking you are a person…'))
      token = await turnstileToken(config.sitekey)
      const snap = await this.vm.snapshot({ dropCaches: true })
      const body = await compress(encodeSnapshot(snap))
      if (body.byteLength > config.maxBytes) {
        await say(
          failed(
            `Share: the snapshot is ${mib(body.byteLength)}, over the ${mib(config.maxBytes)} limit; free some memory and try again`,
          ),
        )
        return 1
      }
      await say(dim(`uploading ${mib(body.byteLength)}…`))
      const response = await fetch('/api/snapshots', {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-turnstile-token': token,
          'x-unkernel-version': pins.unkernel.version,
        },
        body,
      })
      const answer = await response.json().catch(() => ({}))
      if (!response.ok)
        throw new Error(
          answer.error ?? `the upload failed (${response.status})`,
        )
      const link = new URL(`/m/${answer.id}`, location.origin).href
      await say(
        ok(
          `Shared ${this.name}: ${mib(body.byteLength)}, kept 7 days`,
          now() - t,
        ),
      )
      await say('')
      await say(`  ${bold(link)}`)
      await say('')
      await say(
        dim(
          'whoever opens it gets their own copy of this machine, as it is now',
        ),
      )
      navigator.clipboard?.writeText(link).then(
        () => event('link copied'),
        () => {},
      )
      return 0
    } catch (error) {
      await say(failed(`Share: ${error.message}`))
      return 1
    } finally {
      $('turnstile').hidden = true
      $('turnstile').replaceChildren()
    }
  }

  reset() {
    this.stop()
    this.sleeping = null
    this.snapshots = []
    this.term.reset()
    this.setLabel('')
    this.boot().catch((error) => this.line(failed(error.message)))
  }

  close() {
    if (panes.length === 1) return this.reset()
    this.stop()
    this.setState('stopped')
    this.term.dispose()
    this.el.remove()
    panes.splice(panes.indexOf(this), 1)
    if (active === this) {
      active = undefined
      panes[0].focus()
      panes[0].term.focus()
    }
    event(`${this.name} closed`)
    layout()
  }
}

/** What each of unkernel's boot stages did, for its line in the log. */
const STAGES = {
  worker: () => 'Started the kernel worker',
  compile: null,
  download: (_, __, bytes) =>
    `Fetched the kernel${bytes ? `, ${mib(bytes)}` : ''}`,
  compiled: () => 'Compiled the kernel',
  memory: (p) => `Allocated ${p.mib ?? MEMORY_MIB} MiB of memory`,
  instantiate: () => 'Instantiated the kernel',
  start: (_, snapshot) => (snapshot ? 'Restored the machine' : 'Started Linux'),
}

const HELP = [
  `${bold('Hermitbox Linux')} is a sandbox, and these are the things Hermitbox does with one:`,
  '',
  `  ${bold('sleep')}            stop the kernel and free its memory; your next key wakes it`,
  `  ${bold('snapshot')} [name]  save this moment: memory, processes, files`,
  `  ${bold('rewind')} [name]    go back to a snapshot (or to ${bold('boot')})`,
  `  ${bold('snapshots')}        list them`,
  `  ${bold('fork')}             a second machine from this moment, split beside this one`,
  `  ${bold('share')}            a link that forks this machine for whoever opens it`,
  `  ${bold('hbx reset')}        a fresh machine`,
  `  ${bold('about')}            what runs here, and its source`,
  '',
  dim('try:  snapshot;  rm -rf /bin /sbin;  ls;  rewind;  ls'),
].join('\n')

function about() {
  const u = pins.unkernel
  return [
    `${bold('Hermitbox Linux')} is Alpine ${pins.alpine.release.replace(/^v/, 'from unkernel ')}, set up at boot by this page.`,
    `The kernel is unkernel ${u.version} (${u.kernel}, compiled to WebAssembly), unmodified,`,
    'and its JIT runs aarch64 programs. It runs in this tab only, with no network.',
    'A small Worker keeps shared snapshots for 7 days. Everything else stays in the tab.',
    '',
    `kernel GPL-2.0, SDK MIT     ${location.origin}/vendor/unkernel/LICENSE`,
    `third-party notices        ${location.origin}/vendor/unkernel/THIRD-PARTY.md`,
    `exact source               ${u.source}`,
    `a copy of it               ${location.origin}/source/unkernel-${u.commit}.tar.gz`,
    `this page                  https://github.com/hermitbox/hermitbox/tree/main/examples/linux`,
    `Hermitbox                  https://hermitbox.dev  (the same verbs, for sandboxes on your own machines)`,
  ].join('\n')
}

function layout() {
  renderStatus()
  requestAnimationFrame(() => {
    for (const pane of panes) {
      try {
        pane.fit.fit()
        pane.pty?.resize(pane.term.cols, pane.term.rows)?.catch?.(() => {})
      } catch {
        // A pane closing as it is fitted.
      }
    }
  })
}

/** How long the person check may take, a challenge the visitor answers included. */
const TURNSTILE_MS = 90 * 1000
const TURNSTILE_STUCK =
  'the person check did not finish; a content blocker or network filter may be stopping challenges.cloudflare.com'

/** Resolves with a Turnstile token, showing the challenge only if Cloudflare asks for one. */
let turnstileLoaded
function turnstileToken(sitekey) {
  turnstileLoaded ??= new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src =
      'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    script.onload = resolve
    script.onerror = () => {
      script.remove()
      turnstileLoaded = undefined
      reject(new Error(TURNSTILE_STUCK))
    }
    document.head.append(script)
  })
  return turnstileLoaded.then(
    () =>
      new Promise((resolve, reject) => {
        const box = $('turnstile')
        box.replaceChildren()
        box.hidden = false
        const holder = document.createElement('div')
        box.append(holder)
        const timer = setTimeout(
          () => reject(new Error(TURNSTILE_STUCK)),
          TURNSTILE_MS,
        )
        const settle = (done) => (value) => {
          clearTimeout(timer)
          done(value)
        }
        window.turnstile.render(holder, {
          sitekey,
          theme: 'dark',
          appearance: 'interaction-only',
          callback: settle(resolve),
          'error-callback': settle(() =>
            reject(new Error('the person check failed')),
          ),
          'expired-callback': settle(() =>
            reject(new Error('the person check expired')),
          ),
          'timeout-callback': settle(() =>
            reject(new Error('the person check timed out')),
          ),
          'unsupported-callback': settle(() =>
            reject(new Error('this browser cannot run the person check')),
          ),
        })
      }),
  )
}

async function compress(bytes) {
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/**
 * Decompresses a snapshot, refusing one that grows past `limit` bytes before
 * it is all in memory: a snapshot is never larger than the guest's memory.
 */
async function decompress(stream, limit) {
  const reader = stream.pipeThrough(new DecompressionStream('gzip')).getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.length
    if (total > limit) {
      await reader.cancel()
      throw new Error(
        'this snapshot is larger than any machine this page makes',
      )
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.length
  }
  return bytes
}

/** Fetches the snapshot a `/m/<id>` link names, or explains why it can't. */
async function loadLinked(id) {
  const response = await fetch(`/api/snapshots/${id}`)
  if (response.status === 404) {
    throw new Error(
      'this link has expired (links last 7 days) or never existed',
    )
  }
  if (!response.ok) throw new Error(`the download failed (${response.status})`)
  const version = response.headers.get('x-unkernel-version')
  if (version !== pins.unkernel.version) {
    throw new Error(
      'this machine was saved by an older version of the page, which this one cannot resume',
    )
  }
  const bytes = await decompress(response.body, MAX_SNAPSHOT_BYTES)
  return { snapshot: decodeSnapshot(bytes), bytes: bytes.byteLength }
}

/** A hidden tab puts its machines to sleep; they wake on the next key. */
let hiddenTimer
document.addEventListener('visibilitychange', () => {
  clearTimeout(hiddenTimer)
  if (document.hidden) {
    hiddenTimer = setTimeout(() => {
      for (const pane of panes) pane.sleep()
    }, HIDDEN_SLEEP_MS)
  }
})

/** The terminal door's copy button: every line, exactly as shown. */
function copyLine() {
  const button = $('copy-line')
  button.addEventListener('click', () => {
    const lines = [...document.querySelectorAll('.cli code')].map(
      (code) => code.textContent,
    )
    const text = `${lines.join('\n')}\n`
    navigator.clipboard.writeText(text).then(
      () => {
        button.textContent = 'copied'
        setTimeout(() => {
          button.textContent = 'copy'
        }, 1500)
      },
      () => {
        button.textContent = 'select it'
      },
    )
  })
}

/** The first screen folds away at the visitor's first key in a machine. */
function foldOnType() {
  const fold = (event) => {
    if (!event.target.closest?.('.pane')) return
    window.removeEventListener('keydown', fold, true)
    $('snap').hidden = true
    layout()
  }
  window.addEventListener('keydown', fold, true)
}

async function main() {
  copyLine()
  foldOnType()
  const first = new Pane()
  first.focus()
  const t = now()
  const [support, loaded] = await Promise.all([
    checkSupport(),
    Promise.all([
      fetch('/vendor/pins.json').then((r) => r.json()),
      fetch('/api/config').then((r) => r.json()),
    ]),
  ])
  ;[pins, config] = loaded
  if (!support.ok) {
    first.line(
      failed(
        `Checked browser features: this browser lacks WebAssembly with JSPI (${support.problems.join('; ')})`,
      ),
    )
    first.line(`It works in ${BROWSERS}.`)
    first.setState('stopped')
    event('not supported in this browser')
    return
  }
  first.line(ok('Checked browser features', now() - t))
  window.addEventListener('resize', layout)

  const linked = LINK.exec(location.pathname)?.[1]
  if (linked) {
    const fetched = now()
    try {
      const { snapshot, bytes } = await loadLinked(linked)
      first.line(ok(`Fetched a shared machine, ${mib(bytes)}`, now() - fetched))
      first.setLabel('shared copy')
      await first.boot({
        snapshot,
        note: () =>
          dim(
            'This is your own copy of a machine someone shared, as they left it. Nothing you do reaches theirs.',
          ),
      })
      return
    } catch (error) {
      first.stop()
      first.line(failed(`Opened the shared machine: ${error.message}`))
      first.line(dim('booting a fresh one instead'))
      history.replaceState(null, '', '/')
    }
  }
  await first.boot()
}

main().catch((error) => {
  active?.line(failed(error?.message ?? String(error)))
  event('the machine stopped')
})
