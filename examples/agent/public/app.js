/**
 * The console: a conversation with this visitor's agent, a Cloudflare Agent
 * whose Linux lives in the same Durable Object. It finds the visitor's agent
 * again (the address, else this browser's storage) or makes one behind an
 * invisible Turnstile, and prints a systemd-style line for every step it sees
 * finish, timed here: the Worker's clock stands still while it computes, the
 * page's doesn't. Limits are enforced by the Worker and the objects, never
 * here.
 */
const $ = (id) => document.getElementById(id)
const ID = /^[0-9a-f]{32}$/
const KEY = 'hermitbox-agent'

let config
let ws
let status = {}
let state = 'starting'
let busy = false
/** Events of the agent's log this page has drawn. */
let drawn = 0
let reconnecting = false
/** When the visitor's message was sent: every line of its answer is timed from here. */
let sentAt = 0
/** When the Linux last answered a tool call: the idle countdown starts here. */
let usedAt = 0
/** Tool calls waiting for their result, by id: when each was seen. */
const calls = new Map()
/** The paragraph the agent's words are streaming into. */
let saying = null

const now = () => performance.now()
const took = (t) => `${Math.round(now() - t)} ms`
const mib = (b) => `${(b / 1048576).toFixed(1)} MiB`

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

/** How long an agent lives: a day after its last use, a few days in all. */
function lifetime() {
  const l = config.limits
  return `${span(l.lifetimeMs)} after its last use, ${l.maxAgeDays} days at most`
}

function remember(id) {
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
  const stuck = box.scrollHeight - box.scrollTop - box.clientHeight < 40
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined) el.textContent = text
  box.append(el)
  if (stuck) box.scrollTop = box.scrollHeight
  return el
}

/** One systemd-style line. */
function log(kind, text, time) {
  saying = null
  const line = add('div')
  const label = { ok: '  OK  ', fail: 'FAILED', warn: ' WARN ', info: ' INFO ' }
  const css = { ok: 'ok', fail: 'err', warn: 'warn', info: 'info' }
  line.append('[')
  line.append(
    Object.assign(document.createElement('span'), {
      className: css[kind],
      textContent: label[kind],
    }),
  )
  line.append(`] ${text}`)
  if (time) {
    line.append(' ')
    line.append(
      Object.assign(document.createElement('span'), {
        className: 't',
        textContent: `(${time})`,
      }),
    )
  }
  $('s-fill').textContent = text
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
  const answer = await fetch('/api/agents', {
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
    `Created Agent ${body.name}: one Durable Object with a Linux disk of ${mib(l.diskBytes)} in its SQLite; kept ${lifetime()}`,
    took(t),
  )
  remember(body.id)
  connect(body.id)
}

function connect(id) {
  const t = now()
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
  ws = new WebSocket(`${scheme}://${location.host}/agents/linux-agent/${id}`)
  ws.onopen = () => {
    if (!reconnecting)
      log('ok', 'Opened a hibernatable WebSocket to the agent', took(t))
  }
  ws.onmessage = (event) => {
    if (typeof event.data === 'string') onMessage(JSON.parse(event.data))
  }
  ws.onclose = (event) => {
    if (state === 'gone') return
    if (event.code === 4404 || event.code === 4410) return expired()
    reconnecting = true
    setState('offline')
    setTimeout(() => retry(id), 1500)
  }
}

function expired() {
  log(
    'fail',
    `${status.name ?? 'The agent'} has ended (agents are kept ${lifetime()}); it, its Linux and their SQLite rows are deleted. Reload for a new one.`,
  )
  remember('')
  setState('gone')
  ask(false)
}

/** Reconnects, unless the agent is gone. Only the server knows: a use from
 * another tab may have moved the deadline. */
async function retry(id) {
  try {
    const answer = await fetch(`/api/agents/${id}`)
    if (answer.status === 404) return expired()
  } catch {
    return setTimeout(() => retry(id), 3000)
  }
  connect(id)
}

function banner() {
  const lines = [
    [`hi`, 'Hermitbox agent.'],
    [
      'say',
      ` A Cloudflare Agent on Workers AI with its own Linux 7.3.4 in the same Durable Object. Its tools are the Hermitbox SDK's: sandbox_run, sandbox_read, sandbox_write, sandbox_snapshot, sandbox_sleep, sandbox_wake.`,
    ],
  ]
  const p = add('div', 'say')
  for (const [c, t] of lines)
    p.append(
      Object.assign(document.createElement('span'), {
        className: c,
        textContent: t,
      }),
    )
  add(
    'div',
    'info',
    `${span(status.idleMs)} after its last tool call the Linux sleeps into SQLite and the object may leave memory; the next tool call wakes it with its files and processes. Try: "start a counter in the background", wait, then "is it still counting?"`,
  )
}

/** Draws one event, live (timed) or replayed from the agent's log (not). */
function draw(m, live) {
  const since = live && sentAt ? took(sentAt) : ''
  switch (m.t) {
    case 'you':
      saying = null
      add('div', 'you', `› ${m.text}`)
      break
    case 'text':
      if (!saying) saying = add('div', 'say', '')
      saying.textContent += m.text
      if (live) $('log').scrollTop = $('log').scrollHeight
      break
    case 'call':
      saying = null
      if (live) calls.set(m.id, now())
      add('div', 'call', `$ ${m.name} ${m.input}`)
      break
    case 'result': {
      const t = calls.get(m.id)
      calls.delete(m.id)
      const out = add('div', `out${m.failed ? ' bad' : ''}`, m.output)
      if (live && t) {
        out.append(
          Object.assign(document.createElement('span'), {
            className: 't',
            textContent: ` (${took(t)})`,
          }),
        )
      }
      if (live) usedAt = Date.now()
      break
    }
    case 'linux':
      if (m.how === 'booted') {
        log(
          'ok',
          `Booted Linux 7.3.4 in the agent's Durable Object, ${status.memoryMiB} MiB`,
          since,
        )
      } else {
        const where = m.evicted
          ? 'the object had left memory and was started again'
          : 'the object was still in memory'
        log(
          'ok',
          `Woke Linux on a tool call: restored ${mib(m.snapshotBytes)} from SQLite; ${where}`,
          since,
        )
      }
      if (live) setState('awake')
      break
    case 'retried':
      log(
        'info',
        `Linux gave no answer in ${m.seconds} s: stopped it unsaved and woke it again from its last sleep`,
      )
      if (live) setState('asleep')
      break
    case 'slept':
      log(
        'ok',
        `Linux slept${m.idle ? ` after ${span(status.idleMs)} unused` : ''}: ${mib(m.bytes)} of memory into SQLite, kernel stopped; nothing runs now`,
      )
      if (live) setState('asleep')
      break
    case 'forked':
      log(
        'info',
        `Forked from ${m.from}: its conversation and its Linux, files, memory and processes, from one instant`,
      )
      break
    case 'fork':
      log(
        'ok',
        `Forked into ${m.to}: a new agent with this conversation and a copy of this Linux, which is now asleep`,
      )
      if (live) setState('asleep')
      break
    case 'done':
      if (live) {
        log('ok', 'Answered', since)
        status.turnsLeft = m.turnsLeft
        sentAt = 0
        busy = false
        ask(m.turnsLeft > 0)
      }
      break
    case 'error':
      log('fail', m.message)
      // Refused before an answer started; any other error is followed by `done`.
      if (live && m.final) {
        sentAt = 0
        busy = false
        ask(true)
      }
      break
  }
}

function onMessage(m) {
  if (m.t === 'gone') return expired()
  // A use moved the deadline; not part of the conversation's log.
  if (m.t === 'deadline') {
    status.expiresAt = m.expiresAt
    return
  }
  if (m.t === 'hello') {
    const first = !status.name
    status = m
    $('s-name').textContent = `${m.name} · yours`
    $('s-mem').textContent = `${m.memoryMiB}M`
    setState(m.state === 'off' ? 'asleep' : m.state)
    if (first) banner()
    // Events this page hasn't drawn: all of them at first, those missed while
    // the socket was down after a reconnect.
    for (const e of m.log.slice(drawn)) draw(e, false)
    drawn = m.log.length
    busy = m.busy
    if (!busy) sentAt = 0
    reconnecting = false
    ask(m.turnsLeft > 0 && !busy)
    if (m.turnsLeft <= 0)
      log(
        'info',
        'This agent has answered all its messages. Open the page with #new for another.',
      )
    return
  }
  // Every broadcast event is also kept in the agent's log, in the same order;
  // an `own` answer to this page alone isn't.
  if (!m.own) drawn++
  draw(m, true)
}

const TONE = { awake: 'ok', gone: 'err', offline: 'err', thinking: 'warn' }

function setState(next) {
  state = next
  const el = $('s-state')
  el.textContent = next
  el.className = `seg ${TONE[next] ?? ''}`
  paint()
}

function paint() {
  if (status.turnsLeft !== undefined)
    $('s-turns').textContent = `${status.turnsLeft} left`
  const t = Date.now()
  let fill = null
  if (busy) fill = 'the agent is answering'
  else if (state === 'awake' && usedAt) {
    fill = `Linux sleeps in ${span(status.idleMs - (t - usedAt))} unless a tool uses it`
  } else if (state === 'asleep' && status.expiresAt) {
    fill = `Linux asleep in SQLite; the next tool call wakes it · deleted in ${span(status.expiresAt - t)}`
  }
  if (fill) $('s-fill').textContent = fill
}

function ask(open) {
  const q = $('q')
  q.disabled = !open
  q.placeholder = open
    ? 'Ask the agent to do something on its Linux'
    : busy
      ? 'answering…'
      : ''
  if (open) q.focus()
}

/** The page's real limits, in a few words, for the first screen's last line. */
function limitsLine() {
  const hours = Math.round(config.limits.lifetimeMs / 3600000)
  const days = config.limits.maxAgeDays
  return `yours for ${hours} h after your last message, ${days} day${days === 1 ? '' : 's'} at most`
}

/** Whether this page has an agent: until then the code panel keeps its button. */
let claimed = true

function start() {
  setInterval(paint, 1000)
  // The code panel: shown before an agent is made, and from the status line after.
  $('s-code').onclick = () => {
    // The button stays until an agent is made, so the panel never strands a first visit.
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
  $('ask').onsubmit = (event) => {
    event.preventDefault()
    const text = $('q').value.trim()
    if (!text || busy || ws?.readyState !== WebSocket.OPEN) return
    sentAt = now()
    busy = true
    $('q').value = ''
    ask(false)
    ws.send(JSON.stringify({ text }))
    paint()
  }
}

async function main() {
  start()
  config = await (await fetch('/api/config')).json()
  const id = recalled()
  if (id) {
    const t = now()
    const answer = await fetch(`/api/agents/${id}`)
    if (answer.ok) {
      const s = await answer.json()
      log(
        'ok',
        `Found your agent ${s.name}: made ${span(Date.now() - s.createdAt)} ago, its Linux ${s.state}, deleted in ${span(s.expiresAt - Date.now())}`,
        took(t),
      )
      remember(id)
      return connect(id)
    }
    log(
      'info',
      `That agent is gone (agents are kept ${lifetime()}); get a new one below`,
    )
    remember('')
  }
  claimed = false
  // Nothing is made until the visitor asks for it.
  $('limits').textContent = limitsLine()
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
