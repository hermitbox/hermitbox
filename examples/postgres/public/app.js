// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The console: this visitor's PostgreSQL databases, each a Hermitbox
 * sandbox. It finds the visitor's databases again (the address, else this
 * browser's storage) or makes one behind an invisible Turnstile, shows the
 * psql line with its password, runs SQL typed here, and prints a line for
 * every step with Hermitbox's own times: the database made, put to sleep,
 * woken (by this page or by a psql connection), forked. While the page is
 * open it asks every few seconds how the database is, so a sleep and a wake
 * from elsewhere show up. Limits are enforced by the Worker, the database
 * and Hermitbox, never here.
 */
const $ = (id) => document.getElementById(id)
const ID = /^[0-9a-f]{32}$/
const KEY = 'hermitbox-postgres'
/** How often the page asks how the database is. */
const POLL_MS = 5000
const EXAMPLES = [
  'create table notes (id serial primary key, body text, at timestamptz default now());',
  "insert into notes (body) values ('written before it slept');",
  'select * from notes;',
  'select version();',
]

let config
let dbId = ''
let status = {}
let busy = false
/** The database's state as last seen: awake, asleep or gone. */
let state = ''
/** The newest wake this page has shown, by Hermitbox's time. */
let wakeSeen = ''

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

/** The databases this browser holds, newest last. */
function held() {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(kept) ? kept.filter((id) => ID.test(id)) : []
  } catch {
    return []
  }
}

function hold(ids) {
  try {
    localStorage.setItem(KEY, JSON.stringify(ids))
  } catch {
    // Storage blocked: the address still finds the database.
  }
}

function remember(id) {
  dbId = id
  if (id && !held().includes(id)) hold([...held(), id])
  history.replaceState(null, '', id ? `#${id}` : location.pathname)
}

function forget(id) {
  hold(held().filter((other) => other !== id))
  names.delete(id)
}

function recalled() {
  const hash = location.hash.slice(1)
  if (hash === 'new') return ''
  if (ID.test(hash)) return hash
  return held().at(-1) ?? ''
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

function part(className, text) {
  return Object.assign(document.createElement('span'), {
    className,
    textContent: text,
  })
}

/** One systemd-style line, with what it took. */
function log(kind, text, time) {
  const line = add('div')
  const label = { ok: '  OK  ', fail: 'FAILED', info: ' INFO ' }
  const css = { ok: 'ok', fail: 'err', info: 'info' }
  line.append('[', part(css[kind], label[kind]), `] ${text}`)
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

async function post(path, body) {
  const answer = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  const json = await answer.json().catch(() => ({}))
  if (!answer.ok && typeof json.error !== 'string')
    json.error = `The demo's server didn't answer (${answer.status}). Try again in a minute.`
  return { ok: answer.ok, status: answer.status, json }
}

async function create() {
  let token
  try {
    token = await turnstileToken()
  } catch (error) {
    return log('fail', `${error.message}. Reload to try again.`)
  }
  log('info', 'Making your database from the postgres-18 template')
  const made = await post('/api/databases', { token })
  if (!made.ok) return log('fail', made.json.error)
  log(
    'ok',
    `Made ${made.json.name}: PostgreSQL 18 in its own sandbox`,
    seconds(made.json.ms),
  )
  await open(made.json.id)
  ask(true)
  suggest()
}

/** Shows database `id`: its psql line, its state and its wakes. */
async function open(id) {
  const answer = await fetch(`/api/databases/${id}`)
  if (!answer.ok) return false
  remember(id)
  status = await answer.json()
  names.set(id, status.name)
  // Wakes from before this page opened are history: shown once, quietly.
  const last = status.wakes.at(-1)
  wakeSeen = last?.at ?? ''
  if (last)
    log(
      'info',
      `${wakeLine(last)}, ${span(Date.now() - Date.parse(last.at))} ago`,
    )
  state = status.state
  $('conn').hidden = false
  $('first').hidden = true
  $('prompt').textContent = `${status.name}=#`
  $('psql').textContent = psqlLine(status)
  paint()
  showDatabases()
  return true
}

/** The line that connects: it saves the database's own certificate, over
 * this page's HTTPS, and `psql` checks the server holds its key. */
function psqlLine(s) {
  const pem = `${s.name}.crt`
  return `curl -fsSo ${pem} ${location.origin}/api/databases/${s.id}/certificate && psql "postgresql://postgres:${s.password}@${s.host}:${s.port}/postgres?sslmode=verify-ca&sslrootcert=${pem}"`
}

function wakeLine(wake) {
  const by =
    wake.by === 'connection' ? 'a psql connection' : 'a query from this page'
  return `Hermitbox woke ${status.name} for ${by} in ${seconds(wake.ms)}`
}

/** The names of the databases this browser holds, as last seen. */
const names = new Map()

async function showDatabases() {
  const ids = held()
  await Promise.all(
    ids
      .filter((id) => !names.has(id))
      .map(async (id) => {
        const answer = await fetch(`/api/databases/${id}`).catch(() => null)
        if (answer?.ok) names.set(id, (await answer.json()).name)
        else if (answer?.status === 404) forget(id)
      }),
  )
  const box = $('dbs')
  box.replaceChildren()
  const shown = held().filter((id) => names.has(id))
  if (shown.length < 2) return
  for (const id of shown) {
    const a = Object.assign(document.createElement('a'), {
      href: `#${id}`,
      textContent: names.get(id),
      className: id === dbId ? 'on' : '',
    })
    a.onclick = (event) => {
      event.preventDefault()
      if (id !== dbId && !busy) switchTo(id)
    }
    box.append(a)
  }
}

async function switchTo(id) {
  $('log').replaceChildren()
  if (!(await open(id))) {
    forget(id)
    log('info', 'That database has ended')
    return showDatabases()
  }
  log('info', `Showing ${status.name}`)
}

const TONE = { awake: 'ok', asleep: 'warn', gone: 'err' }

function paint() {
  const el = $('s-state')
  el.hidden = !state
  el.textContent = busy ? 'working' : state
  el.className = `seg ${busy ? 'warn' : (TONE[state] ?? '')}`
  $('s-name').hidden = !status.name
  $('s-name').textContent = status.name ?? ''
  const last = status.wakes?.at(-1)
  $('s-wake').hidden = !last
  if (last) $('s-wake').textContent = `last wake ${seconds(last.ms)}`
  const line = $('state')
  line.replaceChildren()
  if (state === 'awake')
    line.append(
      part('ok', '● awake'),
      ` · sleeps ${status.idleS} s after the last connection closes`,
    )
  else if (state === 'asleep')
    line.append(
      part('warn', '○ asleep'),
      ' · nothing runs, the data stays · your next connection wakes it',
    )
  else if (state === 'gone') line.append(part('err', 'gone'))
  if (status.forkOf) line.append(` · a fork of ${status.forkOf}`)
  if (last)
    line.append(
      ` · last woke in ${seconds(last.ms)} for ${last.by === 'connection' ? 'psql' : 'this page'}`,
    )
  if (status.dataBytes)
    line.append(
      ` · ${Math.round(status.dataBytes / 1e6)} MB of ${Math.round(status.maxDataBytes / 1e6)}`,
    )
  if (status.expiresAt)
    line.append(
      ` · deleted in ${span(status.expiresAt - Date.now())} unless used`,
    )
  for (const id of ['fork', 'sleep', 'delete'])
    $(id).disabled = busy || state === 'gone'
  $('sleep').disabled ||= state !== 'awake'
}

/** Takes what a status poll found: a sleep, or wakes this page didn't ask for. */
function seen(next) {
  const was = state
  status = next
  state = next.state
  if (was === 'awake' && state === 'asleep' && !busy)
    log(
      'ok',
      `Hermitbox put ${status.name} to sleep: no connection for ${status.idleS} s. Postgres stopped, the data stays.`,
    )
  for (const wake of status.wakes)
    if (wake.at > wakeSeen) {
      wakeSeen = wake.at
      if (wake.by === 'connection') log('ok', wakeLine(wake), wake.tier)
    }
  paint()
}

function ended() {
  forget(dbId)
  state = 'gone'
  ask(false)
  log('info', 'This database has ended. Open the page with #new for another.')
  paint()
}

async function refresh() {
  try {
    const answer = await fetch(`/api/databases/${dbId}`)
    if (answer.status === 404) ended()
    else if (answer.ok) seen(await answer.json())
  } catch {
    // The next poll asks again.
  }
}

async function poll() {
  if (dbId && !busy && state !== 'gone' && !document.hidden) await refresh()
  setTimeout(poll, POLL_MS)
}

function ask(open) {
  const q = $('q')
  q.disabled = !open
  q.placeholder = open ? 'type SQL and press enter' : ''
  if (open) q.focus({ preventScroll: true })
}

function suggest() {
  const box = $('try')
  box.replaceChildren()
  for (const sql of EXAMPLES) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = sql.length > 40 ? `${sql.slice(0, 38)}…` : sql
    button.title = sql
    button.onclick = () => run(sql)
    box.append(button)
  }
  box.hidden = false
}

/** Runs one action with the input closed, then opens it again. */
async function working(action) {
  busy = true
  ask(false)
  paint()
  try {
    await action()
  } catch (error) {
    log('fail', String(error))
  } finally {
    busy = false
    if (state !== 'gone') ask(true)
    paint()
  }
}

function run(sql) {
  if (!sql || busy || state === 'gone') return
  return working(async () => {
    const line = add('div', 'q')
    line.append(part('', `${status.name}=# `), sql)
    if (state === 'asleep') log('info', `${status.name} is asleep: waking it`)
    const started = performance.now()
    const answer = await post(`/api/databases/${dbId}/sql`, { sql })
    if (answer.status === 404) return ended()
    if (!answer.ok) return log('fail', answer.json.error)
    const r = answer.json
    if (r.wokeMs !== undefined) {
      state = 'awake'
      log(
        'ok',
        `Hermitbox woke ${status.name}; Postgres answered`,
        `${seconds(r.wokeMs)} to wake, ${seconds(r.ms)} to answer`,
      )
    }
    add('div', r.ok ? 'out' : 'bad', r.output || '(no output)')
    add('div', 't', seconds(performance.now() - started))
    state = 'awake'
    // Hermitbox's own record of the wake, for the line above the log.
    if (r.wokeMs !== undefined) await refresh()
  })
}

function sleepNow() {
  return working(async () => {
    log(
      'info',
      `Putting ${status.name} to sleep now, as Hermitbox does after ${status.idleS} s with no connection`,
    )
    const answer = await post(`/api/databases/${dbId}/sleep`)
    if (answer.status === 404) return ended()
    if (!answer.ok) return log('fail', answer.json.error)
    state = 'asleep'
    log(
      'ok',
      `${status.name} is asleep: Postgres stopped, its memory freed, the data kept. Connect with psql or run a query here to wake it.`,
      seconds(answer.json.ms),
    )
  })
}

function forkNow() {
  return working(async () => {
    const parent = status.name
    log(
      'info',
      `Forking ${parent}: a snapshot of its data now, copied into a second sandbox`,
    )
    const answer = await post(`/api/databases/${dbId}/fork`)
    if (answer.status === 404) return ended()
    if (!answer.ok) return log('fail', answer.json.error)
    const { id, name, ms } = answer.json
    names.set(id, name)
    $('log').replaceChildren()
    await open(id)
    log(
      'ok',
      `Forked ${parent} into ${name}, with its own password and port. Changes here leave ${parent} as it was.`,
      seconds(ms),
    )
  })
}

async function deleteNow() {
  if (!confirm(`Delete ${status.name} and its data? This can't be undone.`))
    return
  await working(async () => {
    const answer = await fetch(`/api/databases/${dbId}`, { method: 'DELETE' })
    if (!answer.ok && answer.status !== 404)
      return log('fail', (await answer.json()).error)
    const gone = status.name
    forget(dbId)
    const next = held().at(-1)
    $('log').replaceChildren()
    if (next && (await open(next))) {
      log('ok', `Deleted ${gone}. Showing ${status.name}.`)
      return showDatabases()
    }
    state = 'gone'
    log('ok', `Deleted ${gone}. Open the page with #new for another.`)
  })
}

function limitsLine() {
  const hours = Math.round(config.limits.lifetimeMs / 3600000)
  const days = config.limits.maxAgeDays
  return `yours for ${hours} h after your last use, ${days} day${days === 1 ? '' : 's'} at most`
}

async function copy(button, text) {
  await navigator.clipboard.writeText(text).catch(() => undefined)
  button.textContent = 'copied'
  setTimeout(() => {
    button.textContent = 'copy'
  }, 1500)
}

/** Whether this page has a database: until then the code panel keeps its button. */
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
  $('copy-cli').onclick = () =>
    copy(
      $('copy-cli'),
      [...document.querySelectorAll('.cli code')]
        .map((code) => code.textContent)
        .join('\n'),
    )
  $('copy-psql').onclick = () => copy($('copy-psql'), $('psql').textContent)
  $('how-link').onclick = (event) => {
    event.preventDefault()
    $('how').hidden = false
    $('how').scrollIntoView({ behavior: 'smooth' })
  }
  $('fork').onclick = forkNow
  $('sleep').onclick = sleepNow
  $('delete').onclick = deleteNow
  $('ask').onsubmit = (event) => {
    event.preventDefault()
    const sql = $('q').value.trim()
    $('q').value = ''
    run(sql)
  }
}

async function main() {
  start()
  config = await (await fetch('/api/config')).json()
  $('limits').textContent = limitsLine()
  setTimeout(poll, POLL_MS)
  const id = recalled()
  if (id) {
    if (await open(id)) {
      log(
        'info',
        `Welcome back: ${status.name}${status.forkOf ? `, a fork of ${status.forkOf},` : ''} is ${status.state}, with its data`,
      )
      ask(true)
      suggest()
      return
    }
    forget(id)
    log('info', 'That database has ended; get a new one below')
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
