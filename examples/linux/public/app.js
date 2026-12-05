// SPDX-License-Identifier: Apache-2.0
/**
 * The page: boots unkernel's Linux with Alpine in this tab, puts a shell on a
 * terminal, saves the whole machine to the Worker (`src/worker.ts`) and
 * resumes a saved machine from a `/m/<id>` link. The guest has no network.
 *
 * Not for storing anything: the Worker keeps snapshots, the tab keeps nothing.
 */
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
/** How long the shell waits, in the guest's time, for a restored page to take it over. */
const DETACH_MS = 10 * 60 * 1000
/** The most an encoded snapshot of this guest can take: its memory, plus room for the header. */
const MAX_SNAPSHOT_BYTES = (MEMORY_MIB + 16) * 1024 * 1024
const DISTRO = new URL('/vendor/alpine.erofs', location.origin).href
const LINK = /^\/m\/([a-z0-9]{26})\/?$/
const BROWSERS =
  'Chrome or Edge 137 or later, Firefox 153 or later, or Safari 27 or later'

const $ = (id) => document.getElementById(id)
const statusLine = $('status')
const saveButton = $('save')
const freshButton = $('fresh')

/** @type {any} */ let vm = null
/** @type {any} */ let pty = null
let generation = 0

const term = new Terminal({
  cursorBlink: true,
  convertEol: false,
  fontFamily: '"Departure Mono", ui-monospace, monospace',
  fontSize: 14,
  theme: {
    background: '#050A2E',
    foreground: '#F3EEDD',
    cursor: '#FF5A47',
    selectionBackground: '#2E3DA0',
  },
})
const fit = new FitAddon()
term.loadAddon(fit)

function setStatus(text, kind = '') {
  statusLine.textContent = text
  statusLine.dataset.kind = kind
}

function size() {
  return { cols: term.cols, rows: term.rows }
}

/** Shows the pty's output until it ends, then opens a new shell if the machine still runs. */
async function pump(session, gen) {
  const reader = session.output.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      term.write(value)
    }
  } catch {
    // The kernel stopped or the session was lost; `ended` below says which.
  }
  const ended = await session.ended.catch((error) => ({ type: 'lost', error }))
  if (gen !== generation || !vm) return
  if (ended.type === 'exit') {
    term.write('\r\n[shell exited; starting a new one]\r\n')
    await openShell(gen)
  }
}

async function openShell(gen) {
  const session = await vm.spawn(undefined, [], {
    user: 'root',
    detachable: true,
    detachTimeout: DETACH_MS,
    ...size(),
  })
  if (gen !== generation) return
  pty = session
  pump(session, gen)
}

/** Boots a fresh machine, or resumes `snapshot`. */
async function boot(snapshot) {
  const gen = ++generation
  saveButton.disabled = true
  freshButton.disabled = true
  const started = performance.now()
  setStatus(snapshot ? 'Resuming the saved machine…' : 'Booting Linux…')
  vm = await createKernel({
    distro: DISTRO,
    memoryMiB: MEMORY_MIB,
    cpus: CPUS,
    restore: snapshot,
    onProgress: (p) => {
      if (gen === generation && p?.stage) setStatus(`${p.stage}…`)
    },
  })
  if (gen !== generation) return
  const tty = snapshot?.ttys?.[0]
  if (tty) {
    pty = await vm.attach(tty, { ...size(), replay: true })
    pump(pty, gen)
  } else {
    await openShell(gen)
  }
  const seconds = ((performance.now() - started) / 1000).toFixed(1)
  setStatus(
    `${snapshot ? 'Resumed' : 'Booted'} in ${seconds} s · Alpine Linux, ${MEMORY_MIB} MiB, no network`,
    'ok',
  )
  saveButton.disabled = false
  freshButton.disabled = false
  term.focus()
}

function stop() {
  generation++
  pty = null
  if (vm) {
    try {
      vm.stop()
    } catch {
      // Already stopped.
    }
  }
  vm = null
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

function mib(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

async function save(config, pins) {
  // The machine being saved; New machine waits until the save ends, and
  // nothing below touches the page once another machine has replaced it.
  const gen = generation
  const current = () => gen === generation
  saveButton.disabled = true
  freshButton.disabled = true
  $('share').hidden = true
  try {
    setStatus('Checking you are a person…')
    const token = await turnstileToken(config.sitekey)
    setStatus('Taking a snapshot of the whole machine…')
    const snapshot = await vm.snapshot({ dropCaches: true })
    const body = await compress(encodeSnapshot(snapshot))
    if (body.byteLength > config.maxBytes) {
      throw new Error(
        `the snapshot is ${mib(body.byteLength)}, over the ${mib(config.maxBytes)} limit; free some memory (rm files in /tmp) and try again`,
      )
    }
    setStatus(`Uploading ${mib(body.byteLength)}…`)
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
    if (!current()) return
    if (!response.ok) {
      throw new Error(answer.error ?? `the upload failed (${response.status})`)
    }
    const link = new URL(`/m/${answer.id}`, location.origin).href
    $('link').value = link
    $('share').hidden = false
    setStatus(`Saved ${mib(body.byteLength)}. The machine keeps running.`, 'ok')
  } catch (error) {
    if (current()) setStatus(`Not saved: ${error.message}`, 'error')
  } finally {
    $('turnstile').replaceChildren()
    if (current()) {
      saveButton.disabled = !vm
      freshButton.disabled = false
    }
  }
}

/** Fetches the snapshot a `/m/<id>` link names, or explains why it can't. */
async function loadLinked(id, pins) {
  setStatus('Downloading the saved machine…')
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
  return decodeSnapshot(await decompress(response.body, MAX_SNAPSHOT_BYTES))
}

function copy(button, text) {
  navigator.clipboard.writeText(text).then(
    () => {
      const label = button.textContent
      button.textContent = 'Copied'
      setTimeout(() => {
        button.textContent = label
      }, 1500)
    },
    () => setStatus('Copying was refused by the browser', 'error'),
  )
}

function credits(pins) {
  const u = pins.unkernel
  const p = $('credits')
  p.replaceChildren()
  const link = (href, text) => {
    const a = document.createElement('a')
    a.href = href
    a.textContent = text
    return a
  }
  p.append(
    `Runs unkernel ${u.version} (${u.kernel}, ${pins.alpine.release}), unmodified. The kernel is GPL-2.0 and the SDK MIT: `,
    link('/vendor/unkernel/LICENSE', 'licence'),
    ', ',
    link('/vendor/unkernel/THIRD-PARTY.md', 'third-party notices'),
    '. Its exact source: ',
    link(u.source, `commit ${u.commit.slice(0, 7)}`),
    ' (',
    link(`/source/unkernel-${u.commit}.tar.gz`, 'a copy here'),
    '), built on ',
    link(u.kernelSource, u.kernel),
    '.',
  )
}

const AGENT_PROMPT = [
  'Install Hermitbox on this machine and connect yourself to it.',
  'Run `curl -fsSL https://hbx.sh | sh` as my ordinary user, never with sudo.',
  'Then add `hermitbox mcp` to your MCP settings by its absolute path (~/.local/bin/hermitbox).',
  'It reads the credentials the installer saved, so never copy a key into a config file or this chat.',
  'For anything else, follow https://docs.hermitbox.dev/llms.txt.',
  'Prove it works: create a sandbox, run `echo hello` in it, show me the output, then delete it.',
].join('\n')

async function main() {
  $('copy-prompt').addEventListener('click', (event) =>
    copy(event.currentTarget, AGENT_PROMPT),
  )
  $('copy-link').addEventListener('click', (event) =>
    copy(event.currentTarget, $('link').value),
  )
  const [pins, config] = await Promise.all([
    fetch('/vendor/pins.json').then((r) => r.json()),
    fetch('/api/config').then((r) => r.json()),
  ])
  credits(pins)

  const support = await checkSupport()
  if (!support.ok) {
    $('terminal').hidden = true
    const box = $('unsupported')
    box.hidden = false
    box.textContent = `This browser can't run the machine: it needs WebAssembly with JSPI (${support.problems.join('; ')}). It works in ${BROWSERS}.`
    setStatus('Not supported in this browser', 'error')
    return
  }

  term.open($('terminal'))
  fit.fit()
  window.addEventListener('resize', () => {
    fit.fit()
    pty?.resize(term.cols, term.rows)
  })
  term.onData((data) => {
    pty?.write(data).catch(() => {})
  })

  saveButton.addEventListener('click', () => save(config, pins))
  freshButton.addEventListener('click', () => {
    stop()
    term.reset()
    $('share').hidden = true
    $('forked').hidden = true
    history.replaceState(null, '', '/')
    boot().catch(failed)
  })

  const linked = LINK.exec(location.pathname)?.[1]
  if (linked) {
    try {
      const snapshot = await loadLinked(linked, pins)
      $('forked').hidden = false
      $('forked').textContent =
        'You opened a saved machine. This is your own copy: what you do here changes nothing for whoever shared it.'
      await boot(snapshot)
      return
    } catch (error) {
      stop()
      term.write(
        `Could not resume the saved machine: ${error.message}.\r\nBooting a fresh one instead.\r\n\r\n`,
      )
    }
  }
  await boot()
}

function failed(error) {
  setStatus(`The machine stopped: ${error?.message ?? error}`, 'error')
  freshButton.disabled = false
}

main().catch(failed)
