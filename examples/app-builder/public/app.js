// SPDX-License-Identifier: Apache-2.0
/** The app builder's page: pick or start an app, ask for changes, watch the agent and the
 * preview, step back through versions, fork one beside another, and look inside the sandbox. It
 * talks only to serve.ts. */
const $ = (id) => document.getElementById(id)
const json = { 'content-type': 'application/json' }
const state = { project: undefined, events: undefined, tab: 'metrics' }

async function call(path, body) {
  const response = await fetch(
    path,
    body === undefined
      ? {}
      : { method: 'POST', headers: json, body: JSON.stringify(body) },
  )
  const value = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(value.error?.message ?? response.statusText)
  return value
}
function element(tag, text, attributes = {}) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  for (const [name, value] of Object.entries(attributes))
    node.setAttribute(name, value)
  return node
}
function owner() {
  return $('owner').value.trim()
}

async function refreshProjects() {
  const all = await call('/api/projects')
  const mine = all.filter((project) => project.owner === owner())
  $('projects').replaceChildren(
    ...mine.map((project) => {
      const item = element('li')
      const button = element('button', project.name, {
        class: project.id === state.project?.id ? 'link on' : 'link',
      })
      button.onclick = () => open(project.id)
      item.append(button)
      return item
    }),
  )
  const owners = new Set(all.map((project) => project.owner))
  $('everyone').textContent =
    `${all.length} apps by ${owners.size} ${owners.size === 1 ? 'person' : 'people'}`
}

function frame(project, label) {
  const box = element('figure')
  const caption = element('figcaption')
  caption.append(element('strong', label), ' ')
  if (project.previewUrl) {
    const link = element('a', 'open', {
      href: project.previewUrl,
      target: '_blank',
      rel: 'noopener',
    })
    const reload = element('button', 'reload', { class: 'link' })
    caption.append(link, ' ', reload)
    const view = element('iframe', undefined, {
      src: project.previewUrl,
      title: `${label} preview`,
    })
    reload.onclick = () => {
      view.src = project.previewUrl
    }
    box.append(caption, view)
  } else box.append(caption, element('p', 'No preview yet', { class: 'muted' }))
  return box
}

async function showFrames(project) {
  const frames = [frame(project, project.name)]
  if (project.parent) {
    const parent = await call(`/api/projects/${project.parent.project}`).catch(
      () => undefined,
    )
    if (parent) frames.unshift(frame(parent, parent.name))
  }
  $('frames').replaceChildren(...frames)
  $('frames').className = frames.length > 1 ? 'side' : ''
}

function showVersions(project) {
  $('versions').replaceChildren(
    ...[...project.versions].reverse().map((version) => {
      const item = element('li')
      item.append(
        element('span', `v${version.n} `, { class: 'badge' }),
        element('span', version.prompt),
        ' ',
      )
      const restore = element('button', 'step back here', { class: 'link' })
      restore.onclick = async () => {
        await act(`/api/projects/${project.id}/restore`, { version: version.n })
      }
      const fork = element('button', 'fork to try another idea', {
        class: 'link',
      })
      fork.onclick = async () => {
        const made = await act(`/api/projects/${project.id}/fork`, {
          version: version.n,
        })
        if (made) await open(made.id)
      }
      item.append(restore, ' · ', fork)
      return item
    }),
  )
}

async function act(path, body) {
  try {
    const result = await call(path, body)
    await open(state.project.id)
    return result
  } catch (error) {
    step({ kind: 'done', text: error.message, failed: true })
  }
}

function showStatus(project) {
  const s = project.status ?? {}
  const kept = project.required?.length
    ? `${project.required.join(', ')} guaranteed`
    : `not kept off the host: ${project.refused ?? 'unknown'}`
  $('state').textContent =
    `Sandbox ${project.sandbox.slice(0, 8)} · ${s.state ?? '?'} on the ${s.isolation ?? '?'} tier · ${kept}`
  const sleeping = ['sleeping', 'resting', 'stopped'].includes(s.state)
  $('state').classList.toggle('asleep', sleeping)
  if (sleeping) $('state').textContent += ' · opening the preview wakes it'
}

function step(entry) {
  const item = element('li', undefined, {
    class: entry.kind + (entry.failed ? ' failed' : ''),
  })
  if (entry.kind === 'tool')
    item.append(element('code', entry.name), ' ', entry.detail)
  else item.textContent = entry.text
  $('steps').append(item)
  item.scrollIntoView({ block: 'nearest' })
}

function metrics(sample) {
  const m = sample?.metrics
  if (!m) return
  const mb = (bytes) =>
    bytes === undefined ? '?' : `${(bytes / 1048576).toFixed(0)} MB`
  const rows = [
    [
      'CPU',
      m.cpuCores === undefined ? '?' : `${(m.cpuCores * 100).toFixed(1)}%`,
    ],
    [
      'Memory',
      `${mb(m.memoryWorkingSetBytes ?? m.memoryBytes)} of ${mb(m.memoryLimitBytes)}`,
    ],
    ['Processes', m.pids ?? '?'],
    ['Network in / out', `${mb(m.networkRxBytes)} / ${mb(m.networkTxBytes)}`],
    ['Disk', mb(m.dataUsedBytes)],
    ['At', sample.at ?? ''],
  ]
  const table = element('table')
  for (const [name, value] of rows) {
    const row = element('tr')
    row.append(element('th', name), element('td', String(value)))
    table.append(row)
  }
  $('metrics').replaceChildren(table)
}

/** Follow the project's events, its sandbox's metrics and, while the Logs tab is open, its logs.
 * A new project, sandbox (after a step back) or logging mode reconnects; the server replays the
 * project's events so far, so the steps are drawn again from them. */
function follow(project) {
  const key = `${project.id} ${project.sandbox} ${state.tab === 'logs'}`
  if (state.following === key) return
  state.following = key
  state.events?.close()
  $('logs').textContent = ''
  $('steps').replaceChildren()
  // The replayed events say whether this project is building; until then it isn't.
  $('send').disabled = false
  const events = new EventSource(
    `/api/projects/${project.id}/events${state.tab === 'logs' ? '?logs' : ''}`,
  )
  state.events = events
  events.onmessage = async (message) => {
    const event = JSON.parse(message.data)
    if (event.type === 'step') step(event.step)
    if (event.type === 'turn') {
      $('send').disabled = event.running
      if (event.running) step({ kind: 'text', text: `You: ${event.prompt}` })
    }
    if (event.type === 'error')
      step({ kind: 'done', text: event.message, failed: true })
    if (
      event.type === 'version' ||
      (event.type === 'project' && event.project.id === state.project?.id)
    ) {
      const fresh = await call(`/api/projects/${project.id}`)
      // Another project may have been opened while this was on its way.
      if (state.events !== events) return
      state.project = fresh
      showVersions(fresh)
      showStatus(fresh)
      follow(fresh)
      if (event.type === 'project') await showFrames(fresh)
      if (event.type === 'version')
        for (const view of document.querySelectorAll('iframe'))
          view.setAttribute('src', view.getAttribute('src'))
    }
    if (event.type === 'metrics') metrics(event.data)
    if (event.type === 'log' && event.data.line !== undefined)
      $('logs').textContent += `${event.data.line}\n`
  }
}

async function open(id) {
  const project = await call(`/api/projects/${id}`)
  const changed = state.project?.id !== id
  state.project = project
  $('workspace').hidden = false
  $('name').textContent = project.name
  follow(project)
  showStatus(project)
  showVersions(project)
  await showFrames(project)
  await refreshProjects()
  // What the Database or Isolation tab shows belongs to the project open now.
  if (changed && ['database', 'reach'].includes(state.tab))
    await showTab(state.tab)
}

async function showTab(tab) {
  state.tab = tab
  for (const button of document.querySelectorAll('[data-tab]'))
    button.classList.toggle('on', button.dataset.tab === tab)
  for (const panel of document.querySelectorAll('.tab'))
    panel.hidden = panel.id !== tab
  const project = state.project
  if (!project) return
  follow(project)
  if (tab === 'database') {
    $('database').textContent = 'Reading the database…'
    const tables = await call(`/api/projects/${project.id}/database`).catch(
      (error) => error,
    )
    if (state.project?.id !== project.id) return
    if (tables instanceof Error) {
      $('database').textContent = tables.message
      return
    }
    $('database').replaceChildren(
      ...(tables.length ? tables : [{ table: 'No tables yet', rows: [] }]).map(
        ({ table, rows }) => {
          const block = element('div')
          block.append(
            element('h4', table),
            element('pre', rows.map((row) => JSON.stringify(row)).join('\n')),
          )
          return block
        },
      ),
    )
  }
  if (tab === 'reach') {
    $('reach').textContent = 'Trying from inside the sandbox…'
    const tries = await call(`/api/projects/${project.id}/reach`).catch(
      (error) => error,
    )
    if (state.project?.id !== project.id) return
    if (tries instanceof Error) {
      $('reach').textContent = tries.message
      return
    }
    const table = element('table')
    for (const each of tries) {
      const row = element('tr', undefined, { class: each.outcome })
      row.append(
        element('td', each.label),
        element('td', each.outcome),
        element('td', each.detail, { class: 'muted' }),
      )
      table.append(row)
    }
    const guarantees = Object.entries(project.status?.guarantees ?? {})
      .filter(([, on]) => on)
      .map(([name]) => name)
    $('reach').replaceChildren(
      element(
        'p',
        `Guaranteed by this sandbox: ${guarantees.join(', ') || 'none named'}`,
      ),
      table,
    )
  }
}

$('owner').value = localStorage.getItem('owner') ?? ''
$('owner').onchange = () => {
  localStorage.setItem('owner', owner())
  refreshProjects()
}
$('new').onclick = async () => {
  if (!owner()) return $('owner').focus()
  const name = prompt('Name your app', 'My app')
  if (!name) return
  $('new').disabled = true
  $('new').textContent = 'Making a sandbox…'
  try {
    const project = await call('/api/projects', { owner: owner(), name })
    await open(project.id)
  } catch (error) {
    alert(error.message)
  } finally {
    $('new').disabled = false
    $('new').textContent = 'New app'
  }
}
$('prompt').onsubmit = async (event) => {
  event.preventDefault()
  const request = $('request').value.trim()
  if (!request || !state.project) return
  $('send').disabled = true
  await call(`/api/projects/${state.project.id}/turns`, {
    prompt: request,
  }).catch((error) => step({ kind: 'done', text: error.message, failed: true }))
  $('request').value = ''
}
for (const button of document.querySelectorAll('[data-tab]'))
  button.onclick = () => showTab(button.dataset.tab)
$('sleep').onclick = () => act(`/api/projects/${state.project.id}/sleep`, {})
$('do-export').onclick = async () => {
  $('exported').textContent = 'Exporting…'
  try {
    const done = await call(`/api/projects/${state.project.id}/export`, {
      remote: $('remote').value.trim(),
    })
    $('exported').replaceChildren(
      `Commit ${done.commit.slice(0, 12)}${done.pushed ? ', pushed' : ''}. `,
      element('a', 'Download the bundle', { href: done.bundle }),
      ' (git clone project.bundle)',
    )
  } catch (error) {
    $('exported').textContent = error.message
  }
}
call('/api/config').then((config) => {
  $('agent').textContent = `agent: ${config.agent}`
})
refreshProjects()
setInterval(async () => {
  if (state.project) showStatus(await call(`/api/projects/${state.project.id}`))
}, 5000)
