/**
 * The page: one click makes the visitor's own MCP URL with a sandbox behind it, shown with the
 * ways to add it to an agent, and beside it what the agent did there, line by line as it happens
 * (a socket to the URL's object; a reload reads the same lines). The URL and its secret are kept
 * in this browser, so coming back shows the same sandbox and its lines. The limits come from
 * /api/config, so a copy on another account shows its own.
 */
const $ = (id) => document.getElementById(id)
const KEY = 'hermitbox-mcp-url'

const config = await (await fetch('/api/config')).json()
const l = config.limits
const hours = (s) => `${Math.round(s / 3600)} hours`
const minutes = (s) =>
  s % 60 === 0 && s >= 60
    ? `${s / 60} minute${s === 60 ? '' : 's'}`
    : `${s} seconds`
const seconds = (ms) => `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`
const lifetime = `${hours(l.keepS)} after your agent's last call, ${Math.round(l.maxAgeS / 86400)} days at most`

function how(event) {
  event?.preventDefault()
  $('how').hidden = false
  $('how').scrollIntoView({ behavior: 'smooth' })
}
$('how-link').onclick = how
$('s-how').onclick = how
$('copy-cli').onclick = async () => {
  const lines = [...document.querySelectorAll('.cli code')]
    .map((code) => code.textContent)
    .join('\n')
  await navigator.clipboard.writeText(lines).catch(() => undefined)
  $('copy-cli').textContent = 'copied'
}

$('c-life').textContent = `yours for ${lifetime}`
$('h-idle').textContent = minutes(l.idleS)
$('limits').textContent =
  `Each URL gets one sandbox running ${config.image} (Debian with Node.js), with 512 MiB of memory and no internet, and holds ${l.sandboxes} at once, forks included. ` +
  `It sleeps after ${minutes(l.idleS)} without a call; after ${minutes(l.restS)} asleep its files move to the server's store, and the next command brings them back. ` +
  `A port answers while the sandbox is awake. Everything is kept ${lifetime}, then deleted. ` +
  `When ${l.awake} sandboxes are awake for other visitors, a wake is refused and your agent is told how many seconds to wait. ` +
  `Getting a URL takes a check that you are a person, and one address gets ${l.perAddress} an hour.`

function kept() {
  try {
    const mine = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    return mine?.secret && mine.madeAt + l.maxAgeS * 1000 > Date.now()
      ? mine
      : null
  } catch {
    return null
  }
}
function keep(mine) {
  try {
    localStorage.setItem(KEY, JSON.stringify(mine))
  } catch {
    // Storage blocked: the URL stays on the page until it is closed.
  }
}
function forget() {
  try {
    localStorage.removeItem(KEY)
  } catch {
    // Storage blocked: nothing was kept.
  }
}

const time = (at) =>
  new Date(at).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
const STATES = {
  running: ['awake', 'commands run now'],
  starting: ['waking', ''],
  sleeping: ['asleep', 'its files are kept; the next command wakes it'],
  resting: [
    'resting',
    "its files are in the server's store; the next command brings them back",
  ],
  restoring: ['waking', 'bringing its files back'],
}
const TIERS = {
  booted: 'started again from its files',
  resumed: 'with its memory',
  restored: "with its files brought back from the server's store",
}

let sandboxes = []
let lastWake = null
let made = null
const seen = new Set()

function drawBoxes() {
  const box = $('boxes')
  box.textContent = ''
  if (sandboxes.length === 0) {
    const p = document.createElement('p')
    p.className = 'dim'
    p.textContent =
      'No sandbox: your agent deleted it. sandbox_create makes a new one.'
    box.append(p)
  }
  for (const { id, state } of sandboxes) {
    const [word, more] = STATES[state] ?? [state, '']
    const p = document.createElement('p')
    p.className = 'box'
    p.innerHTML = '<span class="state"></span> <span class="dim"></span>'
    p.children[0].textContent = word
    p.children[1].textContent = `${id.slice(0, 8)}${more ? ` · ${more}` : ''}`
    box.append(p)
  }
  const p = document.createElement('p')
  p.className = 'dim'
  p.textContent = lastWake
    ? `Last wake: ${seconds(lastWake.ms)}, ${TIERS[lastWake.tier] ?? 'awake again'}, at ${time(lastWake.at)}.`
    : made
      ? `Made in ${seconds(made.ms)}. It sleeps after ${minutes(l.idleS)} without a call; the next command wakes it, and the time it took shows here.`
      : ''
  box.append(p)
}

const TOOL_WORDS = {
  sandbox_run: 'run',
  sandbox_start: 'start',
  sandbox_read: 'read',
  sandbox_write: 'write',
  sandbox_list_files: 'list',
  sandbox_search: 'search',
  sandbox_expose: 'expose',
  sandbox_snapshot: 'snapshot',
  sandbox_fork: 'fork',
  sandbox_sleep: 'sleep',
  sandbox_wake: 'wake',
  sandbox_create: 'create',
  sandbox_delete: 'delete',
  sandbox_get: 'look up',
  sandbox_list: 'list sandboxes',
  sandbox_browser: 'browser',
  project_usage: 'usage',
}

function line(event) {
  const li = document.createElement('li')
  const cell = (className, text) => {
    const span = document.createElement('span')
    span.className = className
    span.textContent = text
    li.append(span)
    return span
  }
  cell('when', time(event.at))
  const short = event.sandbox ? event.sandbox.slice(0, 8) : ''
  if (event.kind === 'call') {
    li.className = event.ok ? 'call' : 'call failed'
    cell(
      'what',
      `${TOOL_WORDS[event.tool] ?? event.tool}${event.asked ? `  ${event.asked}` : ''}${event.asleep ? '  (asleep, not woken)' : ''}`,
    )
    cell('took', seconds(event.ms))
    if (event.answer) {
      const out = cell('out', '')
      if (event.ok && /^https:\/\/\S+$/.test(event.answer)) {
        const link = document.createElement('a')
        link.href = event.answer
        link.target = '_blank'
        link.rel = 'noopener'
        link.textContent = event.answer
        out.append(link)
      } else out.textContent = event.answer
    }
  } else if (event.kind === 'woke') {
    li.className = 'wake'
    cell('what', `${short} woke, ${TIERS[event.tier] ?? 'awake again'}`)
    cell('took', seconds(event.ms))
  } else if (event.kind === 'made') {
    li.className = 'wake'
    cell('what', `${short} made`)
    cell('took', seconds(event.ms))
  } else {
    li.className = 'sleep'
    const words = {
      asleep: 'asleep, files kept',
      resting: "resting, files in the server's store",
      deleted: 'deleted',
    }
    cell('what', `${short} ${words[event.kind] ?? event.kind}`)
    cell('took', '')
  }
  return li
}

function add(events) {
  for (const event of events) {
    const key = JSON.stringify(event)
    if (seen.has(key)) continue
    seen.add(key)
    if (event.kind === 'woke') lastWake = event
    if (event.kind === 'made' && !made) made = event
    $('feed').prepend(line(event))
  }
  $('none').hidden = $('feed').children.length > 0
}

let socket = null
let poll = null
function listen(mine) {
  const url = new URL(`/api/u/${mine.secret}/live`, location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  socket = new WebSocket(url)
  socket.onmessage = (message) => {
    const data = JSON.parse(message.data)
    add(data.events ?? [])
    if (data.sandboxes) sandboxes = data.sandboxes
    drawBoxes()
  }
  socket.onclose = () => {
    socket = null
    // Back in a moment: read the URL's state again, then listen again.
    clearTimeout(poll)
    poll = setTimeout(
      () => refresh(mine).then((alive) => alive && listen(mine)),
      3000,
    )
  }
}

/** Reads the URL's state: false when it has ended. */
async function refresh(mine) {
  try {
    const answer = await fetch(`/api/u/${mine.secret}`)
    if (answer.status === 404) {
      ended(mine)
      return false
    }
    const view = await answer.json()
    sandboxes = view.sandboxes
    add(view.events)
    $('until').textContent =
      `Kept ${hours(l.keepS)} after your agent's last call, until ${new Date(view.until).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })} as things stand.`
    drawBoxes()
  } catch {
    // Offline: the page keeps what it showed and tries again.
  }
  return true
}

function ended(mine) {
  forget()
  socket?.close()
  $('mine').hidden = true
  $('first').hidden = false
  $('err').textContent =
    `Your URL (${mine.url.replace(/\/u\/.*/, '/u/…')}) has ended: it went unused for ${hours(l.keepS)} or reached ${Math.round(l.maxAgeS / 86400)} days. Get a new one.`
}

async function show(mine) {
  const url = mine.url
  $('first').hidden = true
  $('mine').hidden = false
  $('url').textContent = url
  $('claude').textContent = `claude mcp add --transport http hermitbox ${url}`
  $('json').textContent = JSON.stringify(
    { mcpServers: { hermitbox: { type: 'http', url } } },
    null,
    2,
  )
  $('prompt').textContent =
    `Add the remote MCP server ${url} to yourself as "hermitbox" (HTTP transport, no sign-in). ` +
    'Then, in the sandbox it gives you, write a small web page to index.html, serve it on port 8080 with Node, expose the port and give me its link.'
  $('cursor').href =
    `cursor://anysphere.cursor-deeplink/mcp/install?name=hermitbox&config=${btoa(JSON.stringify({ url }))}`
  $('vscode').href =
    `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: 'hermitbox', type: 'http', url }))}`
  if (await refresh(mine)) listen(mine)
}

let widget = null
function turnstileToken() {
  return new Promise((resolve, reject) => {
    const go = () => {
      if (widget !== null) window.turnstile.remove(widget)
      widget = window.turnstile.render($('ts'), {
        sitekey: config.siteKey,
        appearance: 'interaction-only',
        callback: resolve,
        'error-callback': () =>
          reject(
            new Error('The check that you are a person failed. Try again.'),
          ),
        'before-interactive-callback': () => {
          $('get').textContent = 'one check that you are a person: bottom right'
        },
        'after-interactive-callback': () => {
          $('get').textContent = 'making your sandbox…'
        },
      })
    }
    const wait = () => (window.turnstile ? go() : setTimeout(wait, 30))
    wait()
  })
}

$('get').onclick = async () => {
  $('get').disabled = true
  $('get').textContent = 'making your sandbox…'
  $('err').textContent = ''
  try {
    const token = await turnstileToken()
    const answer = await fetch('/api/urls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    })
    const body = await answer.json()
    if (!answer.ok) throw new Error(body.error ?? `${answer.status}`)
    const mine = { url: body.url, secret: body.secret, madeAt: Date.now() }
    keep(mine)
    await show(mine)
  } catch (error) {
    $('err').textContent = error.message
    $('get').disabled = false
    $('get').textContent = 'get my URL'
  }
}
$('get').disabled = false

for (const button of document.querySelectorAll('[data-copy]')) {
  button.onclick = async () => {
    await navigator.clipboard
      .writeText($(button.dataset.copy).textContent)
      .catch(() => undefined)
    const was = button.textContent
    button.textContent = 'copied'
    setTimeout(() => {
      button.textContent = was
    }, 1200)
  }
}

const mine = kept()
if (mine) await show(mine)
