// SPDX-License-Identifier: Apache-2.0
/** The app builder's console. A first visit opens on one screen with one button; the click makes
 * the app and builds a first version with the agent, and a returning visitor goes straight back to
 * theirs. Then everything is a command typed at the prompt: anything that isn't a command is a
 * request to the agent. Each thing Hermitbox does prints one boot-log line with how long it took.
 * It talks only to serve.ts. */
const $ = (id) => document.getElementById(id)
const json = { 'content-type': 'application/json' }
const FIRST = [
  'a grocery list called Groceries in green',
  'a reading list called Books in purple',
  'a todo list called Today in teal',
  'a packing list called Trip in orange',
]
const state = {
  config: {},
  project: undefined,
  events: undefined,
  sample: undefined,
  building: false,
  turnStarted: 0,
  lastStep: 0,
  check: undefined,
  waiters: [],
  history: [],
  back: 0,
}

// ---- output ----------------------------------------------------------------

function span(text, cls) {
  const node = document.createElement('span')
  node.textContent = text
  if (cls) node.className = cls
  return node
}
function print(...parts) {
  const row = document.createElement('div')
  for (const part of parts)
    row.append(typeof part === 'string' ? document.createTextNode(part) : part)
  $('out').append(row)
  $('term').scrollTop = $('term').scrollHeight
  return row
}
const ms = (n) =>
  n === undefined
    ? ''
    : ` (${n < 10000 ? `${n} ms` : `${(n / 1000).toFixed(1)} s`})`
function ok(text, took) {
  print('[', span('  OK  ', 'ok'), '] ', text, span(ms(took), 'dim'))
  event(text)
}
function fail(text) {
  print('[', span('FAILED', 'err'), '] ', text)
  event(text, 'err')
}
function note(text) {
  print(span(text, 'dim'))
}
function event(text, cls) {
  $('s-event').textContent = text
  $('s-event').className = `fill wide${cls ? ` ${cls}` : ''}`
}
const short = (id) => `hbx-${id.slice(0, 4)}`

// ---- calls -------------------------------------------------------------------

async function call(path, body) {
  const started = performance.now()
  const response = await fetch(
    path,
    body === undefined
      ? {}
      : { method: 'POST', headers: json, body: JSON.stringify(body) },
  )
  const value = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(value.error?.message ?? response.statusText)
    error.status = response.status
    throw error
  }
  value.took ??= Math.round(performance.now() - started)
  return value
}

/** A tag this browser keeps, so a reload finds its own app again. */
function owner() {
  let tag = localStorage.getItem('owner-tag')
  if (!tag) {
    tag = crypto.randomUUID().slice(0, 8)
    localStorage.setItem('owner-tag', tag)
  }
  return `visitor #${tag}`
}

// ---- the person check --------------------------------------------------------

function loadCheck(siteKey) {
  return new Promise((ready) => {
    const script = document.createElement('script')
    script.src =
      'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    script.async = true
    script.onload = () => {
      state.check = window.turnstile.render('#check', {
        sitekey: siteKey,
        appearance: 'interaction-only',
        execution: 'execute',
        callback: (token) => {
          for (const waiter of state.waiters.splice(0)) waiter.ok(token)
        },
        'error-callback': () => {
          for (const waiter of state.waiters.splice(0))
            waiter.no(new Error('the person check could not run'))
        },
        'before-interactive-callback': () => {
          $('check').hidden = false
          note('One check that you are a person: bottom right')
          event('one check that you are a person: bottom right')
        },
        'after-interactive-callback': () => {
          $('check').hidden = true
        },
      })
      ready()
    }
    document.head.append(script)
  })
}
/** One token for one new sandbox; the widget shows itself only if it needs a person. */
async function token() {
  if (state.check === undefined) return undefined
  const started = performance.now()
  const value = await new Promise((resolve, reject) => {
    state.waiters.push({ ok: resolve, no: reject })
    window.turnstile.reset(state.check)
    window.turnstile.execute(state.check)
  })
  state.checked = Math.round(performance.now() - started)
  return value
}

// ---- the app -----------------------------------------------------------------

function life(project) {
  const minutes = state.config.lifetimeMinutes
  if (!minutes || !project?.createdAt) return ''
  const end = new Date(project.createdAt)
  end.setMinutes(end.getMinutes() + minutes)
  const left = Math.max(0, Math.round((end - Date.now()) / 60000))
  return `deleted in ${left}m`
}
function size() {
  const units = state.config.units
  if (!units) return ''
  return `${((units * 512) / 1024).toFixed(1)}G · ${(units * 0.25).toFixed(2)} cpu`
}
function showStatus() {
  const project = state.project
  $('s-box').textContent = project ? short(project.sandbox) : ''
  $('s-version').textContent = project
    ? `v${project.versions.at(-1)?.n ?? 0}`
    : ''
  $('s-size').textContent = state.sample
    ? `${Math.round((state.sample.memoryWorkingSetBytes ?? state.sample.memoryBytes ?? 0) / 1048576)}M of ${size()}`
    : size()
  $('s-life').textContent = life(project)
  $('ps1').textContent = project ? `${short(project.sandbox)}:~$` : '$'
}
function setState(text, cls) {
  $('s-state').textContent = text
  $('s-state').className = `seg ${cls ?? ''}`
}
function preview(project, reload) {
  const pane = $('preview-pane')
  // An app with nothing built yet shows nothing, never the app that was open before it.
  if (!project?.previewUrl || !project.versions.length) {
    $('preview-title').replaceChildren(span('1:preview', 'hi'))
    const empty = document.createElement('div')
    empty.id = 'preview-pane'
    empty.className = 'preview-empty'
    empty.textContent = 'nothing built yet'
    pane.replaceWith(empty)
    return
  }
  $('preview-title').replaceChildren(
    span('1:preview', 'hi'),
    ` ${short(project.sandbox)} `,
    Object.assign(document.createElement('a'), {
      href: `${project.previewUrl}/`,
      target: '_blank',
      rel: 'noopener',
      textContent: 'open',
    }),
  )
  const src = `${project.previewUrl}/`
  if (pane.tagName !== 'IFRAME') {
    const frame = document.createElement('iframe')
    frame.id = 'preview-pane'
    frame.className = 'preview'
    frame.title = 'preview'
    frame.src = src
    frame.onload = landed
    pane.replaceWith(frame)
  } else if (reload || pane.getAttribute('src') !== src) pane.src = src
}
/** The preview loaded: the first time after a request, say how long it took from the sentence. */
function landed() {
  if (!state.asked) return
  ok('App live in the preview', Math.round(performance.now() - state.asked))
  state.asked = undefined
}

/** Follow the app's events: the agent's steps, versions, and the sandbox's metrics. */
function follow(project) {
  state.events?.close()
  const events = new EventSource(`/api/projects/${project.id}/events`)
  state.events = events
  const refresh = () =>
    call(`/api/projects/${project.id}`).then((fresh) => {
      // Another app may have been opened while this was on its way.
      if (state.events !== events) return
      state.project = fresh
      showStatus()
      preview(fresh, true)
    })
  let syncing
  const sync = () => {
    if (syncing) return
    syncing = call(`/api/projects/${project.id}`)
      .then((fresh) => {
        // This tab's own back moves the app itself.
        if (state.events !== events || state.moving) return
        if (fresh.sandbox !== state.project?.sandbox) {
          ok(`App moved to sandbox ${short(fresh.sandbox)}`)
          return attach(fresh)
        }
        state.project = fresh
        showStatus()
      })
      .catch(() => undefined)
      .finally(() => {
        syncing = undefined
      })
  }
  events.onmessage = (message) => {
    const e = JSON.parse(message.data)
    if (e.type === 'metrics') {
      state.sample = e.data?.metrics
      showStatus()
      return
    }
    // What happened before this page was following is not printed again, but what it changed
    // (whether the app is building, its versions) still counts.
    // Another tab's back or fork moves the app to another sandbox: ask the server which one.
    if (e.type === 'project') {
      sync()
      return
    }
    if (e.replay) {
      if (e.type === 'turn') state.building = e.running
      if (e.type === 'version') refresh()
      return
    }
    if (e.type === 'turn') {
      state.building = e.running
      setState(e.running ? 'building' : 'running', e.running ? 'warn' : 'ok')
      if (e.running) {
        state.turnStarted = performance.now()
        state.lastStep = state.turnStarted
      }
    }
    if (e.type === 'step') step(e.step)
    if (e.type === 'version') {
      ok(`Snapshot v${e.version.n} saved`, e.ms)
      refresh()
    }
    if (e.type === 'error') fail(e.message)
  }
}
function step(entry) {
  const now = performance.now()
  const took = Math.round(now - state.lastStep)
  state.lastStep = now
  if (entry.kind === 'text') note(`  ${entry.text}`)
  else if (entry.kind === 'tool')
    print(
      '[',
      span('  OK  ', 'ok'),
      '] ',
      span(entry.name, 'hi'),
      ` ${entry.detail}`,
      span(ms(took), 'dim'),
    )
  else if (entry.failed) fail(entry.text || 'the agent stopped')
  else
    ok(
      `Agent finished: ${entry.text || 'done'}`,
      Math.round(now - state.turnStarted),
    )
}

async function attach(project, how) {
  state.project = project
  state.building = false
  showStatus()
  setState(project.status?.state ?? 'running', 'ok')
  preview(project)
  follow(project)
  if (how) ok(how, project.ms ?? project.took)
}

async function make() {
  const config = state.config
  for (;;) {
    try {
      const made = await call('/api/projects', {
        owner: owner(),
        name: 'app',
        turnstile: await token(),
      })
      const status = (await call(`/api/projects/${made.id}`)).status ?? {}
      await attach(
        { ...made, status },
        `Created sandbox ${short(made.sandbox)} with its own Postgres, on the ${status.isolation ?? '?'} tier`,
      )
      if (!made.required?.length)
        fail(`Not kept off the host: ${made.refused ?? 'refused'}`)
      else
        note(
          `  ${[
            size(),
            'kept off the host',
            config.egress?.length && `reaches only ${config.egress.join(', ')}`,
            config.lifetimeMinutes &&
              `deleted in ${config.lifetimeMinutes} min`,
          ]
            .filter(Boolean)
            .join('; ')}`,
        )
      return made
    } catch (error) {
      fail(error.message)
      if (error.status !== 503) return undefined
      note('  trying again in 30 s')
      await new Promise((done) => setTimeout(done, 30000))
    }
  }
}

// ---- commands ------------------------------------------------------------------

const HELP = [
  ['<anything else>', 'ask the agent for it; each request ends in a snapshot'],
  ['versions', 'list the snapshots of this app'],
  ['back v2', 'restore v2 into a fresh sandbox'],
  ['fork v2', 'start a second app from v2, next to this one'],
  ['apps / open hbx-…', 'list your apps, or open one'],
  ['sleep / wake', 'sleep the sandbox now; the preview wakes it too'],
  ['stats', "show the sandbox's cpu, memory, processes and disk"],
  ['db', "show the app's postgres tables"],
  ['isolation', 'try to reach the host, neighbours and metadata from inside'],
  ['export', 'download the files as a git bundle'],
  [
    'key sk-… / key clear',
    'use claude or codex with your own key, kept in this tab only',
  ],
  ['new', 'start another app'],
  ['clear / about', ''],
]

function need() {
  if (!state.project) throw new Error('no app yet; type new')
  return state.project
}
const version = (word) => {
  const n = Number(String(word ?? '').replace(/^v/i, ''))
  if (!Number.isInteger(n) || n < 1) throw new Error('name a version, like v2')
  return n
}

const COMMANDS = {
  help() {
    for (const [name, what] of HELP)
      print(span(name.padEnd(22), 'hi'), span(what, 'dim'))
  },
  clear() {
    $('out').replaceChildren()
  },
  about() {
    note(
      'hermitbox build is an example app on the Hermitbox SDK, under Apache-2.0.',
    )
    note(
      'The agent runs in a Hermitbox sandbox on this server. Hermitbox itself is AGPL-3.0.',
    )
    note('The source link below has the code and how to host it yourself.')
  },
  versions() {
    const project = need()
    if (!project.versions.length) return note('no versions yet')
    for (const v of project.versions)
      print(
        span(`v${v.n}`.padEnd(5), 'hi'),
        span(new Date(v.at).toLocaleTimeString().padEnd(12), 'dim'),
        v.prompt,
        v.n === project.versions.at(-1).n ? span('  (current)', 'dim') : '',
      )
  },
  async back(word) {
    const project = need()
    const n = version(word)
    state.moving = true
    const restored = await call(`/api/projects/${project.id}/restore`, {
      version: n,
    }).finally(() => {
      state.moving = false
    })
    await attach(restored)
    ok(
      `Restored v${n} into a fresh sandbox ${short(restored.sandbox)}`,
      restored.ms,
    )
    preview(restored, true)
  },
  async fork(word) {
    const project = need()
    const n = version(word)
    const forked = await call(`/api/projects/${project.id}/fork`, {
      version: n,
      turnstile: await token(),
    })
    ok(
      `Forked v${n} into ${short(forked.sandbox)}, a second app; open ${short(project.sandbox)} to go back`,
      forked.ms,
    )
    await attach(forked)
    preview(forked, true)
  },
  async apps() {
    const mine = await call(
      `/api/projects?owner=${encodeURIComponent(owner())}`,
    )
    if (!mine.length) return note('no apps')
    for (const p of mine)
      print(
        span(short(p.sandbox).padEnd(10), 'hi'),
        `v${p.versions.at(-1)?.n ?? 0}  `.padEnd(5),
        span(p.parent ? `fork of v${p.parent.version}` : 'app', 'dim'),
        p.id === state.project?.id ? span('  (open)', 'dim') : '',
      )
  },
  async open(word) {
    const mine = await call(
      `/api/projects?owner=${encodeURIComponent(owner())}`,
    )
    const want = String(word ?? '').replace(/^hbx-/, '')
    const found = mine.find((p) => want && p.sandbox.startsWith(want))
    if (!found) throw new Error('no app by that name; type apps')
    await attach(await call(`/api/projects/${found.id}`))
    ok(`Opened ${short(found.sandbox)}`)
  },
  async sleep() {
    const project = need()
    const slept = await call(`/api/projects/${project.id}/sleep`, {})
    setState(slept.state, 'warn')
    ok(
      `Sandbox ${short(project.sandbox)} is ${slept.state}; its files and database are kept`,
      slept.ms,
    )
  },
  async wake() {
    const project = need()
    const woke = await call(`/api/projects/${project.id}/wake`, {})
    setState('running', 'ok')
    ok(
      `Woke ${short(project.sandbox)} with its files and database as they were`,
      woke.ms,
    )
    preview(woke, true)
  },
  stats() {
    need()
    const m = state.sample
    if (!m) return note('no sample yet')
    const mb = (b) => (b === undefined ? '?' : `${Math.round(b / 1048576)}M`)
    const rows = [
      [
        'cpu',
        m.cpuCores === undefined ? '?' : `${(m.cpuCores * 100).toFixed(1)}%`,
      ],
      [
        'memory',
        `${mb(m.memoryWorkingSetBytes ?? m.memoryBytes)} of ${mb(m.memoryLimitBytes)}`,
      ],
      ['processes', String(m.pids ?? '?')],
      ['disk', mb(m.dataUsedBytes)],
      ['net in/out', `${mb(m.networkRxBytes)} / ${mb(m.networkTxBytes)}`],
    ]
    for (const [name, value] of rows) print(span(name.padEnd(12), 'dim'), value)
  },
  async db() {
    const project = need()
    const tables = await call(`/api/projects/${project.id}/database`)
    ok(`Read the app's postgres`, tables.took)
    if (!tables.length) return note('  no tables yet')
    for (const { table, rows } of tables) {
      print(span(`  ${table}`, 'hi'), span(` ${rows.length} rows`, 'dim'))
      for (const row of rows.slice(0, 10)) note(`    ${JSON.stringify(row)}`)
    }
  },
  async isolation() {
    const project = need()
    const tries = await call(`/api/projects/${project.id}/reach`)
    ok('Tried from inside the sandbox', tries.took)
    for (const each of Array.isArray(tries) ? tries : []) {
      const blocked = each.outcome === 'blocked'
      const expected = blocked === (each.kind !== 'internet')
      print(
        '[',
        span(blocked ? 'BLOCKED' : 'REACHED', expected ? 'ok' : 'err'),
        '] ',
        each.label,
        span(` ${each.detail}`, 'dim'),
      )
    }
  },
  async export() {
    const project = need()
    const done = await call(`/api/projects/${project.id}/export`, {})
    ok(`Exported commit ${done.commit.slice(0, 12)}`, done.took)
    const link = Object.assign(document.createElement('a'), {
      href: done.bundle,
      textContent: 'project.bundle',
    })
    print('  ', link, span('  (git clone project.bundle)', 'dim'))
  },
  key(word) {
    if (!state.config.visitorKeys)
      throw new Error('this builder runs its own agent')
    if (!word) {
      const kept = sessionStorage.getItem('key')
      return note(
        kept
          ? `a key is kept in this tab: ${agentOf(kept)}`
          : 'no key: the scripted agent builds',
      )
    }
    if (word === 'clear') {
      sessionStorage.removeItem('key')
      return ok('Key forgotten; the scripted agent builds')
    }
    const agent = agentOf(word)
    if (!agent) throw new Error('not an Anthropic or OpenAI key')
    sessionStorage.setItem('key', word)
    ok(`Key kept in this tab only; requests now run ${agent}`)
  },
  async new() {
    await make()
  },
}
function agentOf(key) {
  if (key.startsWith('sk-ant-')) return 'claude'
  if (key.startsWith('sk-')) return 'codex'
  return undefined
}

async function request(text) {
  const project = need()
  if (state.building) throw new Error('still building; wait for its snapshot')
  const key = sessionStorage.getItem('key')
  state.building = true
  state.asked = performance.now()
  try {
    await call(`/api/projects/${project.id}/turns`, {
      prompt: text,
      ...(key ? { key } : {}),
    })
  } catch (error) {
    state.building = false
    state.asked = undefined
    throw error
  }
}

async function run(line) {
  const text = line.trim()
  // A key is never printed back.
  print(
    span($('ps1').textContent, 'dim'),
    ' ',
    text.replace(/^(\s*key\s+)\S+/i, '$1••••'),
  )
  if (!text) return
  // A key never goes in the history, where the arrow keys would bring it back.
  if (!/^key\s+\S/i.test(text)) state.history.push(text)
  state.back = state.history.length
  const [word, ...rest] = text.split(/\s+/)
  const command = COMMANDS[word.toLowerCase()]
  try {
    if (command) await command(...rest)
    else await request(text)
  } catch (error) {
    fail(error.message)
  }
}

// ---- input -------------------------------------------------------------------

$('cmd').addEventListener('keydown', (e) => {
  const input = $('cmd')
  if (e.key === 'Enter') {
    const line = input.value
    input.value = ''
    run(line)
  } else if (e.key === 'ArrowUp' && state.back > 0) {
    input.value = state.history[--state.back]
    e.preventDefault()
  } else if (e.key === 'ArrowDown') {
    state.back = Math.min(state.history.length, state.back + 1)
    input.value = state.history[state.back] ?? ''
    e.preventDefault()
  } else if (e.key === 'l' && e.ctrlKey) {
    COMMANDS.clear()
    e.preventDefault()
  }
})
$('term').addEventListener('click', () => {
  if (!window.getSelection()?.toString()) $('cmd').focus()
})
$('s-help').addEventListener('click', () => run('help'))

/** Type a request into the prompt the way a person would, then send it. */
async function typeIn(text) {
  const input = $('cmd')
  for (const ch of text) {
    input.value += ch
    await new Promise((done) => setTimeout(done, 18))
  }
  input.value = ''
  await run(text)
}

// ---- boot --------------------------------------------------------------------

async function boot() {
  // Listening before the first request, so a click while it loads still counts.
  const clicked = new Promise((click) =>
    $('go').addEventListener('click', click, { once: true }),
  )
  try {
    const config = await call('/api/config')
    state.config = config
    const waits = config.turnstile ? loadCheck(config.turnstile) : undefined
    const mine = await call(
      `/api/projects?owner=${encodeURIComponent(owner())}`,
    ).catch(() => [])
    const latest = mine.at(-1)
    if (latest) {
      enter()
      const project = await call(`/api/projects/${latest.id}`)
      await attach(
        project,
        `Reattached to ${short(project.sandbox)}, ${project.versions.length} versions, ${life(project) || 'kept'}`,
      )
      banner()
      return
    }
    limitLine(config)
    await clicked
    $('go').disabled = true
    enter()
    note('Making your sandbox and its database')
    event('making your sandbox…')
    await waits
    const made = await make()
    banner()
    if (made) await typeIn(FIRST[Math.floor(Math.random() * FIRST.length)])
  } catch (error) {
    enter()
    fail(error.message)
    banner()
  }
}
/** Leave the first screen for the console. */
function enter() {
  $('door').hidden = true
  if (matchMedia('(min-width: 641px)').matches) $('cmd').focus()
}
/** The first screen's limit line, from this server's own settings. */
function limitLine(config) {
  $('limit').textContent = [
    'a demo',
    config.lifetimeMinutes &&
      `deleted ${config.lifetimeMinutes} min after you make it`,
    config.maxProjects && `${config.maxProjects} apps at once`,
  ]
    .filter(Boolean)
    .join(' · ')
}
$('copy').addEventListener('click', async () => {
  await navigator.clipboard
    ?.writeText(
      [...$('cli').querySelectorAll('code')]
        .map((line) => line.textContent)
        .join('\n'),
    )
    .catch(() => undefined)
  $('copy').textContent = 'copied'
  setTimeout(() => {
    $('copy').textContent = 'copy'
  }, 1500)
})
function banner() {
  print('\u00a0')
  print(
    span('Hermitbox build.', 'hi'),
    ' An agent builds your app in a sandbox, and each request ends in a snapshot.',
  )
  print(span('Type what you want built, or help.', 'dim'))
  print('\u00a0')
}
setInterval(showStatus, 30000)
boot()
