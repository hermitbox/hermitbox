/**
 * The console: a psql-like line editor in xterm.js on the visitor's Postgres
 * databases, each a Durable Object. It starts the visitor behind an invisible
 * Turnstile (or finds them again by their cookie), makes `dev`, and prints a
 * systemd-style line for every step, timed here: a Worker's clock stands still
 * while it computes, the page's doesn't. Limits are enforced by the Worker and
 * the objects, never here.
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
const NAME = /^[a-z][a-z0-9_-]{0,30}$/

let config
let term
let db = 'dev'
let databases = []
let expiresAt = 0
/** The visitor's id: made on their click, kept in the address (and this browser) to find their
 * databases again, and sent with every call. */
let visitor = ''
const VISITOR = /^[0-9a-f]{32}$/
const KEPT = 'hermitbox-postgres-visitor'
let line = ''
let buffer = ''
let busy = false
let asleep = false
/** Whether the visitor has a database yet: until they click, the status line says so. */
let have = false
let fillText = ''
const history = []
/** Whether a fork has already pointed at `hermitbox`, which it does once. */
let pointed = false
let back = 0
let pages = 0
let bytes = 0

const now = () => performance.now()
const took = (t) => {
  const ms = now() - t
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`
}
const mib = (b) => `${(b / 1048576).toFixed(1)} MiB`
const span = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  const m = Math.floor((s % 3600) / 60)
  if (s < 86400) return `${Math.floor(s / 3600)}h${m ? ` ${m}m` : ''}`
  const h = Math.floor((s % 86400) / 3600)
  return `${Math.floor(s / 86400)}d${h ? ` ${h}h` : ''}`
}

/** One systemd-style line. */
function log(kind, text, time) {
  const tag = {
    ok: `[${C.ok}  OK  ${C.off}]`,
    fail: `[${C.err}FAILED${C.off}]`,
    info: `[${C.dim} INFO ${C.off}]`,
  }[kind]
  const t = time ? ` ${C.dim}(${time})${C.off}` : ''
  term.write(`${tag} ${text}${t}\r\n`)
  fillText = text
  paint()
}

const prompt = () => `${db}${buffer ? '-' : '='}# `

function redraw() {
  term.write(`\r\x1b[2K${prompt()}${line}`)
}

async function call(path, body) {
  const answer = await fetch(`/api/${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(visitor ? { 'Hermitbox-Visitor': visitor } : {}),
    },
    body: JSON.stringify(body ?? {}),
  })
  const result = await answer.json().catch(() => ({
    ok: false,
    error: { message: `the demo answered ${answer.status}` },
  }))
  return { ...result, status: answer.status }
}

/** A result as psql prints one: aligned columns, then the row count. */
function table(result) {
  if (!result.fields.length) {
    if (result.affected)
      term.write(`${C.dim}${result.affected} affected${C.off}\r\n`)
    return
  }
  const widths = result.fields.map((f, i) =>
    Math.max(f.length, ...result.rows.map((row) => row[i].length)),
  )
  const cell = (text, i) => ` ${text.padEnd(widths[i])} `
  term.write(`${result.fields.map((f, i) => cell(f, i)).join('|')}\r\n`)
  term.write(`${widths.map((w) => '-'.repeat(w + 2)).join('+')}\r\n`)
  for (const row of result.rows)
    term.write(
      `${row.map((v, i) => cell(v.replace(/\n/g, ' '), i)).join('|')}\r\n`,
    )
  const more =
    result.rowCount > result.rows.length ? `, ${result.rows.length} shown` : ''
  term.write(
    `(${result.rowCount} row${result.rowCount === 1 ? '' : 's'}${more})\r\n`,
  )
}

/** Runs SQL on the current database and reports how it found Postgres. */
async function sql(text, quiet = false) {
  const t = now()
  const answer = await call('sql', { db, sql: text })
  const time = took(t)
  if (answer.pages !== undefined) {
    pages = answer.pages
    bytes = answer.bytes
  }
  if (answer.start === 'made') log('ok', `Made database ${db}`, time)
  else if (answer.start === 'woke')
    log('ok', `Woke ${db} with your data, ${pages} pages`, time)
  asleep = false
  if (!answer.ok) {
    const where = answer.error.code
      ? ` ${C.dim}(${answer.error.code})${C.off}`
      : ''
    term.write(`${C.err}ERROR:${C.off}  ${answer.error.message}${where}\r\n`)
    return answer
  }
  if (!quiet) {
    for (const result of answer.results) table(result)
    if (answer.start === 'running') log('ok', `Ran on ${db}`, time)
  }
  return answer
}

async function fork(from, to) {
  if (!databases.includes(from))
    return log('fail', `There is no database ${from}`)
  if (!NAME.test(to ?? ''))
    return log(
      'fail',
      'fork FROM TO: TO is a lowercase letter, then letters, digits, - or _',
    )
  const t = now()
  const answer = await call('fork', { from, to })
  if (!answer.ok) return log('fail', answer.error.message)
  databases.push(to)
  log(
    'ok',
    `Forked ${from} into ${to}: ${answer.pages} pages (${mib(answer.bytes)}) copied to a new database`,
    took(t),
  )
  db = to
  log('info', `Now on ${to}; \\c ${from} goes back`)
  if (!pointed) {
    pointed = true
    log('info', `Type ${C.hi}hermitbox${C.off} to do this on your own machine`)
  }
}

/** psql's \\dx: installed extensions, by name pattern (* as wildcard). */
async function extensions(pattern = '*') {
  if (!/^[a-z0-9_*]+$/.test(pattern))
    return log('fail', '\\dx takes a name pattern: letters, digits, _ and *')
  const like = pattern.replaceAll('*', '%')
  const answer = await sql(
    `SELECT e.extname AS "Name", e.extversion AS "Version", n.nspname AS "Schema", c.description AS "Description" FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace LEFT JOIN pg_description c ON c.objoid = e.oid AND c.classoid = 'pg_extension'::regclass WHERE e.extname LIKE '${like}' ORDER BY 1`,
  )
  if (!answer.ok || answer.results[0].rowCount) return
  const available = await sql(
    `SELECT name FROM pg_available_extensions WHERE installed_version IS NULL AND name LIKE '${like}' ORDER BY 1`,
    true,
  )
  for (const [name] of available.ok ? available.results[0].rows : [])
    log('info', `${name} is here but not installed: CREATE EXTENSION ${name};`)
}

/** How psql, or an app, on the visitor's own machine reaches the current database: Hermitbox's
 * bridge serves it on 127.0.0.1 and prints its DATABASE_URL. */
async function conninfo() {
  const answer = await call('conninfo', { db })
  if (!answer.ok) return log('fail', answer.error.message)
  log(
    'info',
    `${db} speaks Postgres's wire over a WebSocket. From your machine:`,
  )
  for (const line of [
    INSTALL,
    `HERMITBOX_PG_TOKEN='${answer.token}' hermitbox db bridge --wire '${answer.url}'`,
    "psql 'postgres://postgres:…@127.0.0.1:…/postgres'   # the DATABASE_URL it prints, or your app with it",
  ])
    term.write(`  ${C.hi}${line}${C.off}\r\n`)
  log(
    'info',
    "the token is this database's alone and ends with it; it travels in a WebSocket header, never in a URL",
  )
}

async function sleep() {
  const t = now()
  const answer = await call('sleep', { db })
  if (!answer.ok) return log('fail', answer.error.message)
  asleep = true
  pages = answer.pages
  bytes = answer.bytes
  log(
    'ok',
    `${db} sleeps: Postgres shut down, ${answer.pages} pages (${mib(answer.bytes)}) kept; any key wakes it`,
    took(t),
  )
}

function help() {
  const rows = [
    ['SQL;', 'runs on the current database; end it with ;'],
    [
      '\\dx [NAME]',
      'installed extensions; pgvector is here: CREATE EXTENSION vector;',
    ],
    ['\\l', 'your databases'],
    ['\\c NAME', 'switch database'],
    ['fork FROM TO', 'copy FROM into a new database TO, beside it'],
    ['sleep', 'shut Postgres down; any key wakes it'],
    ['stats', 'pages stored, awake or not'],
    ['connect', 'psql or your app on your own machine, on this database'],
    ['about', 'what runs here'],
    ['hermitbox', 'the same database on your own machine'],
    ['copy', 'copy a prompt for your coding agent to do that'],
  ]
  for (const [verb, what] of rows)
    term.write(`  ${C.hi}${verb.padEnd(14)}${C.off}${what}\r\n`)
}

function about() {
  log(
    'info',
    'PGlite 0.3.15: Postgres 17.5 built for WebAssembly (Apache-2.0 or PostgreSQL licence), with pgvector 0.8.0',
  )
  log(
    'info',
    'a development database: one backend (one connection at a time) and 128 MB of memory for Postgres and its pages together',
  )
  log(
    'info',
    "its data directory is 8 KiB pages in the object's SQLite; pages of zeros take no rows",
  )
  log(
    'info',
    `a visitor's databases are deleted ${span(config.limits.lifetimeMs)} after their last use, and each lasts at most ${span(config.limits.maxAgeMs)}; idle ones sleep after ${span(config.limits.idleMs)}`,
  )
}

/** What this demo is built with, and how to have the same on your own machine. */
const INSTALL = 'curl -fsSL https://hbx.sh | sh'
const GUIDE =
  'https://github.com/hermitbox/hermitbox/blob/main/docs/guides/databases.md'
/** How to build this same database in your own Cloudflare account. */
const SHOWCASE = 'https://docs.hermitbox.dev/showcases/get-your-own-postgres/'
/** The copy-prompt: what a visitor pastes to their coding agent. */
const AGENT_PROMPT = [
  'Give this project a development Postgres database with Hermitbox.',
  `Install Hermitbox with \`${INSTALL}\` as my ordinary user, never with sudo.`,
  "Run `hermitbox db create dev` and put the DATABASE_URL it prints into the project's local environment file, never a committed one.",
  "Run the project's migrations against it, then tell me the URL and what the migrations did.",
  `For more, follow ${GUIDE}.`,
].join('\n')

function hermitbox() {
  log(
    'info',
    `${C.hi}Built with Hermitbox.${C.off} The same database, on your machine:`,
  )
  for (const line of [
    INSTALL,
    'hermitbox db create dev       # prints DATABASE_URL',
    'hermitbox db fork dev pr-1    # a copy that goes its own way',
  ])
    term.write(`  ${C.hi}${line}${C.off}\r\n`)
  log('info', 'This same database, in your own Cloudflare account:')
  for (const line of [
    'hermitbox db link cloudflare --account <id>',
    'hermitbox db create dev --on cloudflare',
    '{ "image": "oven/bun:1", "postgres": { "name": "dev", "on": "cloudflare" } }',
  ])
    term.write(`  ${C.hi}${line}${C.off}\r\n`)
  log(
    'info',
    `the last line is a sandbox spec: the sandbox gets DATABASE_URL for dev; how: ${SHOWCASE}`,
  )
  log(
    'info',
    'a development database, as your own user: one backend, sleeps when nothing is connected',
  )
  log(
    'info',
    `for your coding agent: type ${C.hi}copy${C.off} (or the copy prompt button) for a prompt to paste; the guide: ${GUIDE}`,
  )
}

/** Puts the agent prompt on the clipboard and says so in the log. */
async function copyPrompt() {
  try {
    await navigator.clipboard.writeText(AGENT_PROMPT)
    log('ok', 'Copied the prompt; paste it to your coding agent')
  } catch {
    log('info', 'Your browser kept the clipboard closed; the prompt:')
    for (const line of AGENT_PROMPT.split('\n')) term.write(`  ${line}\r\n`)
  }
}

/** One line typed at the prompt. */
async function enter(text) {
  const trimmed = text.trim()
  if (!buffer) {
    const [verb, ...args] = trimmed.split(/\s+/)
    if (verb === 'help' || verb === '\\?') return help()
    if (verb === 'about') return about()
    // Only the bare words: `copy (select 1) to stdout;` is SQL.
    if (['hermitbox', '\\q', 'exit'].includes(trimmed)) return hermitbox()
    if (trimmed === 'copy') return copyPrompt()
    if (verb === 'sleep') return sleep()
    if (verb === 'fork')
      return fork(args.length > 1 ? args[0] : db, args.at(-1))
    if (verb === '\\l') {
      for (const name of databases)
        term.write(`  ${name === db ? C.hi : ''}${name}${C.off}\r\n`)
      return
    }
    if (verb === '\\c') {
      if (!databases.includes(args[0]))
        return log('fail', `There is no database ${args[0]}`)
      db = args[0]
      return log('info', `You are now connected to database "${db}"`)
    }
    if (verb === '\\dx') return extensions(args[0])
    if (verb === '\\conninfo' || verb === 'connect') return conninfo()
    if (verb === 'stats') {
      const answer = await call('stats', { db })
      if (!answer.ok) return log('fail', answer.error.message)
      return log(
        'info',
        `${db}: ${answer.awake ? 'awake' : 'asleep'}, ${answer.pages} pages (${mib(answer.bytes)}) kept`,
      )
    }
    if (!trimmed) return
  }
  buffer = buffer ? `${buffer}\n${text}` : text
  if (!trimmed.endsWith(';')) return
  const statement = buffer
  buffer = ''
  await sql(statement)
}

function paint() {
  if (!have) return
  $('s-db').hidden = false
  $('s-db').textContent = db
  $('s-state').hidden = false
  $('s-state').textContent = busy ? 'running' : asleep ? 'asleep' : 'awake'
  // Sizes show once a query has reported them, never as a placeholder.
  $('s-pages').hidden = !pages
  $('s-pages').textContent = `${pages} pages`
  $('s-size').hidden = !bytes
  $('s-size').textContent = mib(bytes)
  const left = expiresAt ? ` · deleted in ${span(expiresAt - Date.now())}` : ''
  $('s-fill').textContent = `${asleep ? 'any key wakes it' : fillText}${left}`
}

/** Keys in the order typed: a key that arrives while a statement runs waits for it. */
let keys = Promise.resolve()

async function key(data) {
  if (asleep) {
    busy = true
    term.write('\r\x1b[2K')
    await sql('SELECT 1', true)
    busy = false
    redraw()
  }
  if (data.startsWith('\x1b')) {
    if (data === '\x1b[A' || data === '\x1b[B') {
      const step = data === '\x1b[A' ? -1 : 1
      back = Math.max(0, Math.min(history.length, back + step))
      line = history[back] ?? ''
      redraw()
    }
    return
  }
  for (const ch of data) {
    if (ch === '\r') {
      const text = line
      line = ''
      term.write('\r\n')
      if (text.trim()) history.push(text)
      back = history.length
      busy = true
      try {
        await enter(text)
      } catch (error) {
        log('fail', String(error))
      }
      busy = false
      redraw()
    } else if (ch === '\x7f') {
      if (line) {
        line = line.slice(0, -1)
        term.write('\b \b')
      }
    } else if (ch === '\x03') {
      line = ''
      buffer = ''
      term.write('^C\r\n')
      redraw()
    } else if (ch >= ' ') {
      line += ch
      term.write(ch)
    }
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
        'error-callback': () =>
          reject(new Error('the check that you are a person failed')),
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

/** Keeps the visitor's id in the address and this browser; none clears both. */
function remember(id) {
  visitor = id
  try {
    if (id) localStorage.setItem(KEPT, id)
    else localStorage.removeItem(KEPT)
  } catch {
    // Storage blocked: the address still finds the databases.
  }
  window.history.replaceState(null, '', id ? `#${id}` : location.pathname)
}

/** The id this address, or this browser, kept; `#new` asks for none. */
function recalled() {
  const hash = location.hash.slice(1)
  if (hash === 'new') return ''
  if (VISITOR.test(hash)) return hash
  try {
    const kept = localStorage.getItem(KEPT) ?? ''
    return VISITOR.test(kept) ? kept : ''
  } catch {
    return ''
  }
}

/** Finds the databases a kept id names; false when they have ended. */
async function resume() {
  const t = now()
  const found = await call('databases')
  // Only the Worker saying they ended (410) forgets the id; any other failure keeps it, so a
  // reload tries again rather than losing the visitor's databases.
  if (found.status === 410) {
    remember('')
    log(
      'info',
      'Your databases from this address have ended; get new ones below',
    )
    return false
  }
  if (!found.ok)
    throw new Error(
      `Couldn't reach your databases (${found.error.message}); reload to try again`,
    )
  // Kept in both places, so the address shown finds them and this browser does next time.
  remember(visitor)
  have = true
  databases = found.databases
  // The selected database may have ended (its maximum age) while a fork of it lives on.
  if (!databases.includes(db)) db = databases[0]
  expiresAt = found.expiresAt
  log('ok', `Found your databases: ${databases.join(', ')}`, took(t))
  return true
}

/** The page's real limits, in a few words, for the first screen's last line. */
function limitsLine() {
  const hours = Math.round(config.limits.lifetimeMs / 3600000)
  const days = Math.round(config.limits.maxAgeMs / 86400000)
  return `yours for ${hours} h after your last query, ${days} day${days === 1 ? '' : 's'} at most`
}

/** The first screen: what the visitor gets, the button that makes it, and the same in their own
 * terminal. Nothing is made on page load; the click makes it. */
function offer() {
  $('limits').textContent = limitsLine()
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
  return new Promise((resolve, reject) => {
    $('get').onclick = () => {
      $('first').hidden = true
      term.focus()
      claim().then(resolve, reject)
    }
  })
}

async function claim() {
  const clicked = now()
  have = true
  fillText = 'making your database'
  busy = true
  paint()
  // Turnstile runs on the click, invisible unless Cloudflare asks for a check.
  const token = await turnstileToken()
  const started = await call('start', { token })
  if (!started.ok) throw new Error(started.error.message)
  remember(started.visitor)
  databases = started.databases
  expiresAt = started.expiresAt
  const answer = await sql('SELECT version()', true)
  const version = answer.ok
    ? answer.results[0].rows[0][0].split(' on ')[0]
    : 'Postgres'
  fillText = ''
  log('ok', `${db} is yours: ${version}`, took(clicked))
}

async function begin() {
  const kept = recalled()
  if (kept) {
    visitor = kept
    if (await resume()) return
  }
  await offer()
}

async function start() {
  term = new window.Terminal({
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue(
      '--mono',
    ),
    fontSize: matchMedia('(max-width: 640px)').matches ? 12 : 13,
    cursorBlink: true,
    scrollback: 4000,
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
  new ResizeObserver(() => fit.fit()).observe($('term'))
  $('s-get').onclick = () => {
    term.write('\r\x1b[2K')
    hermitbox()
    redraw()
  }
  $('s-copy').onclick = async () => {
    term.write('\r\x1b[2K')
    await copyPrompt()
    redraw()
  }
  $('s-help').onclick = () => {
    term.write('\r\x1b[2K')
    help()
    redraw()
  }
  setInterval(paint, 1000)
  term.onData((data) => {
    keys = keys.then(() => key(data))
  })
  config = await (await fetch('/api/config')).json()
  busy = true
  keys = begin().then(() => {
    busy = false
    term.write(
      `${C.dim}Type SQL ending with ;, ${C.off}connect${C.dim} for psql on your laptop, or help.${C.off}\r\n`,
    )
    redraw()
  })
  await keys
}

start().catch((error) => {
  if (term) log('fail', String(error.message ?? error))
})
