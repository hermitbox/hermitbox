/**
 * The page: one click makes the visitor's own MCP URL (a sign-in and its
 * machine), shown with the ways to add it to an agent and kept in this
 * browser until its maximum age: the URL itself is kept a day after its last
 * use, which only the server sees. The shared OAuth URL and the limits come from
 * /api/config, so a copy on another account shows its own.
 */
const $ = (id) => document.getElementById(id)
const KEY = 'hermitbox-mcp-url'

const config = await (await fetch('/api/config')).json()
const l = config.limits
const minutes = (ms) => `${Math.round(ms / 60000)} minutes`
const hours = (ms) => `${Math.round(ms / 3600000)} hours`
const DAY = 24 * 3600000
const day = (ms) =>
  new Date(ms).toLocaleDateString([], {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  })
/** How long a URL lives: a day after its last use, a few days in all. */
const lifetime = `${hours(l.lifetimeMs)} after your agent last uses it, ${l.maxAgeDays} days at most`

/** Shows how it works below the first screen, and scrolls to it. */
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

$('shared').textContent = config.url
$('c-life').textContent = `yours for ${lifetime}`
$('limits').textContent =
  `Each URL gets one machine (${l.memoryMiB} MiB of memory, ${l.diskBytes / 1048576} MiB of disk, one CPU, no network) and may fork it into ${l.machinesPerSignIn - 1} more. ` +
  `A machine keeps ${l.snapshots} snapshots, runs its kernel at most ${minutes(l.awakeMs)} in all and sleeps after ${Math.round(l.idleMs / 1000)} seconds unused. ` +
  `Everything is kept ${lifetime}, then deleted. Getting one takes a check that you are a person; the demo makes ${l.signInsPerHour} an hour, ${l.perAddress} per address.`

function kept() {
  try {
    const mine = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    return mine?.madeAt && mine.madeAt + l.maxAgeDays * DAY > Date.now()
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
    // Storage blocked: the URL is still on the page until it is closed.
  }
}

/** Shows URL `mine.url` and the ways to add it. */
function show(mine) {
  const url = mine.url
  $('first').hidden = true
  $('mine').hidden = false
  $('until').textContent = `(${mine.name}, kept ${hours(l.lifetimeMs)} after its last use, until ${day(mine.madeAt + l.maxAgeDays * DAY)} at the latest)`
  $('url').textContent = url
  $('claude').textContent = `claude mcp add --transport http hermitbox ${url}`
  $('json').textContent = JSON.stringify(
    { mcpServers: { hermitbox: { url } } },
    null,
    2,
  )
  $('prompt').textContent =
    `Add the remote MCP server ${url} to yourself as "hermitbox" (HTTP transport, no sign-in). ` +
    'Then use its tools to run a command on the Linux machine it gives you, snapshot it, and show me sandbox_list.'
  $('cursor').href =
    `cursor://anysphere.cursor-deeplink/mcp/install?name=hermitbox&config=${btoa(JSON.stringify({ url }))}`
  $('vscode').href =
    `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: 'hermitbox', type: 'http', url }))}`
  $('s-fill').textContent = mine.name
}

/** The widget of the last attempt: removed before the next, so a retry gets a fresh token. */
let widget = null

function turnstileToken() {
  return new Promise((resolve, reject) => {
    const box = $('ts')
    const go = () => {
      if (widget !== null) window.turnstile.remove(widget)
      widget = window.turnstile.render(box, {
        sitekey: config.siteKey,
        appearance: 'interaction-only',
        callback: resolve,
        'error-callback': () => reject(new Error('the check that you are a person failed')),
        'before-interactive-callback': () => {
          $('get').textContent = 'one check that you are a person: bottom right'
        },
        'after-interactive-callback': () => {
          $('get').textContent = 'making your machine…'
        },
      })
    }
    const wait = () => (window.turnstile ? go() : setTimeout(wait, 30))
    wait()
  })
}

$('get').onclick = async () => {
  $('get').disabled = true
  $('get').textContent = 'making your machine…'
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
    const made = { ...body, madeAt: Date.now() }
    keep(made)
    show(made)
  } catch (error) {
    $('err').textContent = error.message
    $('get').disabled = false
    $('get').textContent = 'get my URL'
  }
}

// Clickable only now that the page has its config and the handler.
$('get').disabled = false

/** Whether the server still has URL `mine`: unused for a day, it is gone
 * before its maximum age. Unknown (offline) counts as alive. */
async function alive(mine) {
  try {
    const answer = await fetch('/api/urls/alive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: mine.url }),
    })
    return answer.ok ? (await answer.json()).alive === true : true
  } catch {
    return true
  }
}

const mine = kept()
if (mine && (await alive(mine))) show(mine)
else if (mine) {
  try {
    localStorage.removeItem(KEY)
  } catch {
    // Storage blocked: nothing was kept.
  }
  $('err').textContent = `${mine.name} has ended: it went unused for ${hours(l.lifetimeMs)}. Get a new one.`
}

for (const button of document.querySelectorAll('[data-copy]')) {
  button.onclick = async () => {
    await navigator.clipboard.writeText($(button.dataset.copy).textContent)
    const was = button.textContent
    button.textContent = 'copied'
    setTimeout(() => {
      button.textContent = was
    }, 1200)
  }
}
