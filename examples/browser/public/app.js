/**
 * The page: one click makes the visitor's own browser (a Durable Object),
 * after a Turnstile check; then each address typed is loaded by the engine
 * through that object, and its screenshot is shown and kept. The object's id
 * is in the address's hash and in this browser's storage, so coming back
 * finds the same pages. Nothing is made on load.
 */
const $ = (id) => document.getElementById(id)
const KEY = 'hermitbox-browser'
const ID = /^[0-9a-f]{32}$/

const config = await (await fetch('/api/config')).json()
const l = config.limits
let id = ''
let state = null
/** The page shown: a visit's number, or 0 for none. */
let shown = 0
/** Kept true until a browser is made, so the claim button never goes away first. */
let claimed = true

function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  const h = Math.floor(s / 3600)
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d ${h % 24}h`
}
const lifetime = () =>
  `${span(l.lifetimeMs)} after its last use, ${l.maxAgeDays} days at most`
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`

function remember(value) {
  try {
    if (value) localStorage.setItem(KEY, value)
    else localStorage.removeItem(KEY)
  } catch {
    // Storage blocked: the address's hash still finds the browser.
  }
  history.replaceState(null, '', value ? `#${value}` : location.pathname)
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

function note(text, error = false) {
  $('note').textContent = text
  $('note').className = error ? 'note err' : 'note'
}

/** The status line says only what is true of a browser that exists; the
 * day's page budget shows once it is running low. */
function paintStatus() {
  if (!state) return
  $('s-name').textContent = state.name
  $('s-kept').hidden = false
  $('s-kept').textContent = `${state.visits.length} pages kept`
  $('s-fill').textContent =
    `${state.pagesLeftThisHour} pages left this hour · deleted ${span(l.lifetimeMs)} after your last use`
  const low = config.pagesLeftToday < l.pagesPerDay / 5
  $('s-day').hidden = !low
  $('s-day').textContent = `${config.pagesLeftToday} pages left today`
}

function show(visit) {
  shown = visit.i
  // As an address bar: the page shown's address, all selected on a click.
  $('addr').value = visit.url
  for (const b of $('pages').querySelectorAll('button'))
    b.classList.toggle('on', Number(b.dataset.i) === visit.i)
  const when = new Date(visit.at).toLocaleString()
  if (visit.error) {
    $('shot').hidden = true
    return note(`${visit.url}: ${visit.error} (${when})`, true)
  }
  note(`${visit.url} · loaded in ${seconds(visit.ms)} · ${when}`)
  $('shot').src = `/api/browsers/${id}/pages/${visit.i}.png`
  $('shot').alt = `the page at ${visit.url}`
  $('shot').hidden = false
}

function paintPages() {
  const list = $('pages')
  list.replaceChildren(
    Object.assign(document.createElement('p'), {
      textContent: state.visits.length ? 'your pages' : 'no pages yet',
    }),
  )
  for (const visit of state.visits) {
    const b = document.createElement('button')
    b.type = 'button'
    b.dataset.i = visit.i
    b.title = visit.url
    const host = URL.canParse(visit.url) ? new URL(visit.url).host : visit.url
    b.append(
      Object.assign(document.createElement('span'), {
        className: 't',
        textContent: `${new Date(visit.at).toTimeString().slice(0, 5)} `,
      }),
      host + (visit.error ? ' ✗' : ''),
    )
    b.onclick = () => show(visit)
    list.append(b)
  }
}

/** Reads the browser's state: true, 'gone' when the demo says it has ended,
 * or false when it couldn't be reached. */
async function refresh() {
  try {
    const answer = await fetch(`/api/browsers/${id}`)
    if (answer.status === 404) return 'gone'
    if (!answer.ok) return false
    state = await answer.json()
  } catch {
    return false
  }
  paintPages()
  paintStatus()
  return true
}

function ready() {
  $('addr').disabled = false
  $('go').disabled = false
  $('addr').focus()
}

$('go-form').onsubmit = async (event) => {
  event.preventDefault()
  const typed = $('addr').value.trim()
  if (!typed || !id) return
  $('go').disabled = true
  $('addr').disabled = true
  $('shot').hidden = true
  const started = performance.now()
  const tick = setInterval(
    () =>
      note(
        `loading ${typed} · ${seconds(performance.now() - started)}`,
      ),
    100,
  )
  try {
    const answer = await fetch(`/api/browsers/${id}/visit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: typed }),
    })
    const body = await answer.json()
    clearInterval(tick)
    if (!answer.ok) return note(body.error, true)
    config.pagesLeftToday = Math.max(0, config.pagesLeftToday - 1)
    await refresh()
    show(body)
  } catch (error) {
    clearInterval(tick)
    note(String(error), true)
  } finally {
    ready()
  }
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
          box.classList.add('shown')
          note('One check that you are a person: bottom right')
        },
        'after-interactive-callback': () => box.classList.remove('shown'),
      })
    }
    const wait = () => (window.turnstile ? go() : setTimeout(wait, 30))
    wait()
  })
}

/** Makes the visitor's browser; false, with the reason shown, when it can't. */
async function create() {
  note('checking that you are a person')
  let token
  try {
    token = await turnstileToken()
  } catch (error) {
    note(`${error.message}. Try again.`, true)
    return false
  }
  note('making your browser')
  const t = performance.now()
  let answer
  let body
  try {
    answer = await fetch('/api/browsers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    })
    body = await answer.json()
  } catch (error) {
    note(`The request failed (${error.message}). Try again.`, true)
    return false
  }
  if (!answer.ok) {
    note(body.error ?? `The demo answered ${answer.status}. Try again.`, true)
    return false
  }
  id = body.id
  remember(id)
  await refresh()
  note(
    `Your browser ${body.name} is ready, made in ${Math.round(performance.now() - t)} ms. It is kept ${lifetime()}.`,
  )
  ready()
  return true
}

// The click that focuses the bar selects its address; its mouseup would
// otherwise drop the selection.
let focusing = false
$('addr').onfocus = () => {
  $('addr').select()
  focusing = true
}
$('addr').onmouseup = (event) => {
  if (focusing) event.preventDefault()
  focusing = false
}

$('s-code').onclick = () => {
  $('get').hidden = claimed
  // Shown and scrolled to, unless it is already what the visitor sees.
  const showing = !$('first').hidden && !$('how').hidden
  $('how').hidden = false
  $('first').hidden = showing
  if (!showing) $('how').scrollIntoView({ behavior: 'smooth' })
}
paintStatus()
$('limits').textContent =
  `yours for ${Math.round(l.lifetimeMs / 3600000)} h after your last visit, ${l.maxAgeDays} days at most`
$('c-day').textContent = l.pagesPerDay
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

let unreachable = false
const recall = recalled()
if (recall) {
  id = recall
  const found = await refresh()
  if (found === true) {
    remember(id)
    note(
      `Your browser ${state.name}, made ${span(Date.now() - state.createdAt)} ago, with ${state.visits.length} pages kept.`,
    )
    if (state.visits[0]) show(state.visits[0])
    ready()
  } else if (found === 'gone') {
    id = ''
    remember('')
    note(`That browser is gone (browsers are kept ${lifetime()}); get a new one.`)
  } else {
    // Unreachable is not gone: the id stays, and a reload finds the browser.
    unreachable = true
    note('The demo could not be reached. Reload to find your browser.', true)
  }
}
// Until a browser is made, the first screen comes back after a refusal, with
// the reason under it, so the visitor can try again without reloading.
claimed = Boolean(id) || unreachable
while (!claimed) {
  $('first').hidden = false
  $('get').hidden = false
  $('get').focus()
  await new Promise((resolve) => {
    $('get').onclick = resolve
  })
  $('first').hidden = true
  claimed = await create()
  if (!claimed) {
    const why = $('c-err') ?? document.createElement('p')
    why.id = 'c-err'
    why.className = 'err'
    why.textContent = $('note').textContent
    $('get').after(why)
  }
}
