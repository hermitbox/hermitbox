// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The console: a conversation with this visitor's agent, whose computer is a
 * Hermitbox sandbox. It finds the visitor's agent again (the address, else
 * this browser's storage) or makes one behind an invisible Turnstile, and
 * prints a systemd-style line for every step: the computer made and woken,
 * with Hermitbox's own times, each command and its output, each link. While
 * the computer is awake it asks every few seconds whether Hermitbox has put
 * it to sleep, and says so when it has. Limits are enforced by the Worker,
 * the agent and Hermitbox, never here.
 */
const $ = (id) => document.getElementById(id)
const ID = /^[0-9a-f]{32}$/
const KEY = 'hermitbox-agent'
/** How often the page asks for the computer's state while nothing answers. */
const POLL_MS = 5000

let config
let ws
let agentId = ''
let status = {}
let busy = false
/** Events of the agent's log this page has drawn. */
let drawn = 0
/** When the visitor's message was sent: its answer is timed from here. */
let sentAt = 0
/** Tool calls waiting for their result, by id: when each was seen. */
const calls = new Map()
/** The computer's state as last seen: awake, asleep or gone. */
let computer = ''
/** When the computer was last seen awake after a command. */
let usedAt = 0

const now = () => performance.now()
const took = (t) => seconds(now() - t)
const seconds = (ms) =>
  ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`

function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  const h = Math.floor(s / 3600)
  if (h < 48) return `${h}h`
  return `${Math.floor(h / 24)}d`
}

function remember(id) {
  agentId = id
  try {
    if (id) localStorage.setItem(KEY, id)
    else localStorage.removeItem(KEY)
  } catch {
    // Storage blocked: the address still finds the agent.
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

/** Appends an element to the log, keeping the newest line in view. */
function add(tag, className, text) {
  const box = $('log')
  const stuck = box.scrollHeight - box.scrollTop - box.clientHeight < 60
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined) el.textContent = text
  box.append(el)
  if (stuck) box.scrollTop = box.scrollHeight
  return el
}

/** The agent's answer, with the URLs of its own servers as links. */
function said(answer) {
  // The model writes Markdown; its bold marks are dropped, the rest kept.
  const text = answer.replace(/\*\*([^*\n]+)\*\*/g, '$1')
  // A server's links are its port's URL and anything under it.
  const own = (status.servers ?? []).map(
    (server) => server.url.match(/^.*\/ports\/\d+/)?.[0] ?? server.url,
  )
  const box = $('log')
  const stuck = box.scrollHeight - box.scrollTop - box.clientHeight < 60
  const el = add('div', 'say')
  let at = 0
  for (const match of text.matchAll(/https:\/\/[^\s<>()`*"']+/g)) {
    const url = match[0].replace(/[.,;:!?]+$/, '')
    if (!own.some((root) => url === root || url.startsWith(`${root}/`)))
      continue
    el.append(text.slice(at, match.index), link(url))
    at = match.index + url.length
  }
  el.append(text.slice(at))
  if (stuck) box.scrollTop = box.scrollHeight
}

function part(className, text) {
  return Object.assign(document.createElement('span'), {
    className,
    textContent: text,
  })
}

function link(url) {
  return Object.assign(document.createElement('a'), {
    href: url,
    textContent: url,
    target: '_blank',
    rel: 'noopener',
  })
}

/** One systemd-style line, with what it took. */
function log(kind, text, time, extra) {
  const line = add('div')
  const label = { ok: '  OK  ', fail: 'FAILED', info: ' INFO ' }
  const css = { ok: 'ok', fail: 'err', info: 'info' }
  line.append('[', part(css[kind], label[kind]), `] ${text}`)
  if (extra) line.append(extra)
  if (time) line.append(' ', part('t', `(${time})`))
  $('s-fill').textContent = text
  return line
}

function turnstileToken() {
  return new Promise((resolve, reject) => {
    const box = $('ts')
    const go = () =>
      window.turnstile.render(box, {
        sitekey: config.siteKey,
        appearance: 'interaction-only',
        callback: resolve,
        'error-callback': () =>
          reject(new Error('The check that you are a person failed')),
        'before-interactive-callback': () => {
          box.classList.add('shown')
          log('info', 'One check that you are a person: bottom right')
        },
        'after-interactive-callback': () => box.classList.remove('shown'),
      })
    const wait = () => (window.turnstile ? go() : setTimeout(wait, 30))
    wait()
  })
}

async function create() {
  let token
  try {
    token = await turnstileToken()
  } catch (error) {
    log('fail', `${error.message}. Reload to try again.`)
    return setComputer('gone')
  }
  log('info', 'Making your agent and its computer')
  const t = now()
  const answer = await fetch('/api/agents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  })
  const body = await answer.json()
  if (!answer.ok) {
    log('fail', body.error)
    return setComputer('gone')
  }
  remember(body.id)
  connect(body.id, took(t))
}

function connect(id, madeIn) {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
  ws = new WebSocket(`${scheme}://${location.host}/api/agents/${id}/socket`)
  ws.onmessage = (event) => onMessage(JSON.parse(event.data), madeIn)
  ws.onclose = (event) => {
    if (computer === 'gone') return
    if (event.code === 4404 || event.code === 4410) return ended()
    setTimeout(() => retry(id), 1500)
  }
}

function ended() {
  log(
    'fail',
    `${status.name ?? 'The agent'} has ended; it, its computer and its files are deleted. Reload for a new one.`,
  )
  remember('')
  setComputer('gone')
  ask(false)
}

async function retry(id) {
  try {
    const answer = await fetch(`/api/agents/${id}`)
    if (answer.status === 404) return ended()
  } catch {
    return setTimeout(() => retry(id), 3000)
  }
  connect(id)
}

const SHELL = 'sandbox_shell'

/** A tool call as one line: the command, the file, or the server. */
function callLine(m) {
  let input = {}
  try {
    input = JSON.parse(m.input)
  } catch {
    // Shown as it came.
  }
  const line = add('div', 'call')
  const b = (text) =>
    Object.assign(document.createElement('b'), { textContent: text })
  if (m.name === SHELL) line.append('$ ', b(input.command ?? m.input))
  else if (m.name === 'sandbox_write')
    line.append(
      'write ',
      b(input.path ?? ''),
      ` (${input.textChars ?? (input.text ?? '').length} characters)`,
    )
  else if (m.name === 'sandbox_read') line.append('read ', b(input.path ?? ''))
  else if (m.name === 'sandbox_list_files')
    line.append('list ', b(input.path ?? '.'))
  else if (m.name === 'sandbox_serve')
    line.append(`serve port ${input.port}: `, b(input.command ?? ''))
  else line.append(`${m.name} ${m.input}`)
}

/** A tool's answer, as the visitor reads it. */
function resultText(m) {
  let output
  try {
    output = JSON.parse(m.output)
  } catch {
    return m.output
  }
  if (output?.error) return output.error
  if (m.name === SHELL) {
    const text = `${output.stdout ?? ''}${output.stderr ?? ''}`.trimEnd()
    const code = output.code === 0 ? '' : `exit ${output.code}`
    return [text, code, output.note].filter(Boolean).join('\n') || '(no output)'
  }
  if (m.name === 'sandbox_write') return 'written'
  if (m.name === 'sandbox_read') return output.text ?? m.output
  if (m.name === 'sandbox_serve') return output.url ?? m.output
  return m.output
}

function showLinks() {
  const servers = status.servers ?? []
  const box = $('links')
  box.replaceChildren()
  box.hidden = servers.length === 0
  for (const { port, url } of servers)
    box.append(part('', `:${port} `), link(url))
}

/** Draws one event, live (timed) or replayed from the agent's log (not). */
function draw(m, live) {
  const since = live && sentAt ? took(sentAt) : ''
  switch (m.t) {
    case 'made':
      log(
        'ok',
        `Made your agent's computer: a Hermitbox sandbox with ${config.limits.memoryMb} MB of memory and no internet; Hermitbox took ${seconds(m.ms)}`,
      )
      if (live) setComputer('awake')
      break
    case 'you':
      add('div', 'you', `› ${m.text}`)
      $('try').hidden = true
      break
    case 'woke':
      log(
        'ok',
        `Woke the computer from sleep with its files in ${seconds(m.ms)}`,
      )
      if (live) {
        $('s-wake').textContent = `woke in ${seconds(m.ms)}`
        $('s-wake').hidden = false
        setComputer('awake')
      }
      break
    case 'awake':
      if (live) setComputer('awake')
      break
    case 'call':
      if (live) calls.set(m.id, now())
      callLine(m)
      break
    case 'result': {
      const t = calls.get(m.id)
      calls.delete(m.id)
      const out = add('div', `out${m.failed ? ' bad' : ''}`, resultText(m))
      if (live && t) out.append(part('t', ` (${took(t)})`))
      if (live) usedAt = Date.now()
      break
    }
    case 'url': {
      log('ok', `Serving port ${m.port} at `, '', link(m.url))
      const servers = (status.servers ?? []).filter((s) => s.port !== m.port)
      status.servers = [...servers, { port: m.port, url: m.url }]
      showLinks()
      break
    }
    case 'text':
      said(m.text.trim())
      break
    case 'done':
      if (live) {
        log('ok', 'Answered', since)
        status.turnsLeft = m.turnsLeft
        sentAt = 0
        busy = false
        usedAt = Date.now()
        ask(m.turnsLeft > 0)
        paint()
      }
      break
    case 'error':
      log('fail', m.message)
      if (live && m.final) {
        sentAt = 0
        busy = false
        ask(true)
      }
      break
  }
}

function suggest() {
  const box = $('try')
  box.replaceChildren()
  for (const text of [
    'Make a web page with a to-do list that keeps its items, and give me its link',
    'Write a Python script that prints the primes under 100 and run it',
    'Draw y = sin(x) as an SVG chart on a page and serve it',
  ]) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = text
    button.onclick = () => send(text)
    box.append(button)
  }
  box.hidden = false
}

function onMessage(m, madeIn) {
  if (m.t === 'hello') {
    const first = !status.name
    status = m
    $('s-name').textContent = m.name
    $('s-turns').hidden = false
    if (first) {
      if (madeIn) log('ok', `Made your agent ${m.name}`, madeIn)
      else
        log(
          'ok',
          `Found your agent ${m.name}: made ${span(Date.now() - m.createdAt)} ago, deleted in ${span(m.expiresAt - Date.now())} unless you use it`,
        )
    }
    for (const e of m.log.slice(drawn)) draw(e, false)
    drawn = m.log.length
    setComputer(m.computer)
    showLinks()
    busy = m.busy
    if (!busy) sentAt = 0
    ask(m.turnsLeft > 0 && !busy)
    if (first && !m.log.some((e) => e.t === 'you') && m.turnsLeft > 0) suggest()
    if (m.turnsLeft <= 0)
      log(
        'info',
        'This agent has answered all its messages. Open the page with #new for another.',
      )
    paint()
    return
  }
  // Every event but a refusal to this page alone is kept in the agent's log.
  if (!m.own) drawn++
  draw(m, true)
}

const TONE = { awake: 'ok', gone: 'err', answering: 'warn' }

function setComputer(next) {
  if (next === 'asleep' && computer === 'awake' && !busy)
    log(
      'ok',
      `Hermitbox put the computer to sleep, unused for over ${config.limits.idleS} s: nothing runs, its files stay. Your next message, or a visit to one of its links, wakes it.`,
    )
  else if (next === 'awake' && computer === 'asleep' && !busy && !sentAt)
    log('info', 'The computer woke for a visit to one of its links')
  computer = next
  paint()
}

function paint() {
  const el = $('s-state')
  const shown = busy ? 'answering' : computer
  el.hidden = !shown
  el.textContent =
    shown === 'awake' || shown === 'asleep' ? `computer ${shown}` : shown
  el.className = `seg ${TONE[shown] ?? ''}`
  if (status.turnsLeft !== undefined)
    $('s-turns').textContent = `${status.turnsLeft} messages left`
  if (busy) $('s-fill').textContent = 'the agent is working'
  else if (computer === 'awake' && usedAt)
    $('s-fill').textContent = 'sleeps about a minute after its last use'
  else if (computer === 'asleep' && status.expiresAt)
    $('s-fill').textContent =
      `computer asleep; your next message wakes it · deleted in ${span(status.expiresAt - Date.now())} unless used`
}

/** Asks for the computer's state while nothing answers, so the page sees
 * Hermitbox put it to sleep, and a link's visit wake it. */
async function poll() {
  if (agentId && !busy && computer !== 'gone' && !document.hidden) {
    try {
      const answer = await fetch(`/api/agents/${agentId}`)
      if (answer.status === 404) ended()
      else if (answer.ok) {
        const s = await answer.json()
        status.expiresAt = s.expiresAt
        if (!busy) setComputer(s.computer)
      }
    } catch {
      // The next poll asks again.
    }
  }
  setTimeout(poll, POLL_MS)
}

function ask(open) {
  const q = $('q')
  q.disabled = !open
  q.placeholder = open
    ? 'Ask the agent to do something on its computer'
    : busy
      ? 'working…'
      : ''
  if (open && matchMedia('(min-width: 641px)').matches) q.focus()
}

function send(text) {
  if (!text || busy || ws?.readyState !== WebSocket.OPEN) return
  sentAt = now()
  busy = true
  $('q').value = ''
  ask(false)
  ws.send(JSON.stringify({ text }))
  paint()
}

function limitsLine() {
  const hours = Math.round(config.limits.lifetimeMs / 3600000)
  const days = config.limits.maxAgeDays
  return `yours for ${hours} h after your last message, ${days} day${days === 1 ? '' : 's'} at most`
}

/** Whether this page has an agent: until then the code panel keeps its button. */
let claimed = true

function start() {
  setInterval(paint, 1000)
  $('s-code').onclick = () => {
    $('get').hidden = claimed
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
  $('ask').onsubmit = (event) => {
    event.preventDefault()
    send($('q').value.trim())
  }
}

async function main() {
  start()
  config = await (await fetch('/api/config')).json()
  $('limits').textContent = limitsLine()
  setTimeout(poll, POLL_MS)
  const id = recalled()
  if (id) {
    const answer = await fetch(`/api/agents/${id}`)
    if (answer.ok) {
      remember(id)
      return connect(id)
    }
    log('info', 'That agent has ended; get a new one below')
    remember('')
  }
  claimed = false
  $('first').hidden = false
  $('get').focus()
  await new Promise((resolve) => {
    $('get').onclick = resolve
  })
  $('first').hidden = true
  claimed = true
  await create()
}

main().catch((error) => log('fail', String(error)))
