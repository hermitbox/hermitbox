/**
 * The forks showcase: one agent writes a small project whose test fails,
 * forks itself three times (each fork gets the conversation and a copy of
 * the Linux, files, memory and processes), each fork tries a different fix,
 * and the fork whose test passes is kept while the others are deleted.
 * Every step is timed here, in the page. The caps are the Worker's and the
 * agents', never this page's.
 */
const $ = (id) => document.getElementById(id)
const now = () => performance.now()
const took = (t) => `${Math.round(now() - t)} ms`

/** The broken project the first agent writes, and the three fixes. */
const SETUP = `Write these two files exactly as given, with sandbox_write, and do not fix or change anything: the test is meant to fail for now.
calc.sh:
add() { echo $(($1 - $2)); }
test.sh:
. /data/proj/calc.sh
if [ "$(add 2 3)" = 5 ]; then echo PASS; else echo FAIL; exit 1; fi
Then run: sh /data/proj/test.sh, and tell me what it printed.`
const FIXES = [
  ['times', '*'],
  ['plus', '+'],
  ['divide', '/'],
]
const fix = (op) =>
  `In /data/proj/calc.sh, change the operator in add from - to ${op} and change nothing else. Then run: sh /data/proj/test.sh, and say whether it printed PASS or FAIL.`

let config

function line(kind, text, time) {
  const el = document.createElement('div')
  const label = { ok: '  OK  ', fail: 'FAILED', info: ' INFO ' }[kind]
  const css = { ok: 'ok', fail: 'err', info: 'info' }[kind]
  el.append('[')
  el.append(
    Object.assign(document.createElement('span'), {
      className: css,
      textContent: label,
    }),
  )
  el.append(`] ${text}`)
  if (time)
    el.append(
      Object.assign(document.createElement('span'), {
        className: 't',
        textContent: ` (${time})`,
      }),
    )
  $('log').append(el)
  $('log').scrollTop = $('log').scrollHeight
  $('s-fill').textContent = text
}

function note(text, className = 'out') {
  $('log').append(
    Object.assign(document.createElement('div'), {
      className,
      textContent: text,
    }),
  )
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
        'before-interactive-callback': () => box.classList.add('shown'),
        'after-interactive-callback': () => box.classList.remove('shown'),
      })
    const wait = () => (window.turnstile ? go() : setTimeout(wait, 30))
    wait()
  })
}

async function api(path, init) {
  const answer = await fetch(path, init)
  const body = await answer.json()
  if (!answer.ok) throw new Error(body.error ?? `${answer.status}`)
  return body
}

/**
 * Sends one message to agent `id` and resolves with its answer's events,
 * once the agent says it is done.
 */
function ask(id, text) {
  return new Promise((resolve, reject) => {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
    const ws = new WebSocket(
      `${scheme}://${location.host}/agents/linux-agent/${id}`,
    )
    const events = []
    let sent = false
    ws.onmessage = (event) => {
      const m = JSON.parse(event.data)
      if (m.t === 'hello') {
        if (!sent) ws.send(JSON.stringify({ text }))
        sent = true
        return
      }
      if (m.t === 'error' && m.final) {
        ws.close()
        return reject(new Error(m.message))
      }
      events.push(m)
      if (m.t === 'done') {
        ws.close()
        resolve(events)
      }
    }
    let finished = false
    const end = (fn) => (value) => {
      finished = true
      fn(value)
    }
    resolve = end(resolve)
    reject = end(reject)
    ws.onerror = () => reject(new Error('the connection to the agent failed'))
    ws.onclose = () => {
      if (!finished) reject(new Error('the agent closed the connection'))
    }
  })
}

/** Waits until agent `id`'s Linux is asleep (its idle sleep), so the next one can wake. */
function rest(id) {
  return new Promise((resolve) => {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
    const ws = new WebSocket(
      `${scheme}://${location.host}/agents/linux-agent/${id}`,
    )
    const done = () => {
      clearTimeout(timer)
      ws.close()
      resolve()
    }
    // Never longer than the idle sleep and a margin.
    const timer = setTimeout(done, config.limits.idleMs + 5000)
    ws.onmessage = (event) => {
      const m = JSON.parse(event.data)
      if (m.t === 'hello' && m.state !== 'awake') done()
      if (m.t === 'slept') done()
    }
    ws.onerror = done
  })
}

/** The last command result in an answer, and whether the test passed. */
function verdict(events) {
  const results = events.filter(
    (e) => e.t === 'result' && e.name === 'sandbox_run',
  )
  const last = results.at(-1)?.output ?? ''
  // The test prints one word; an agent may have printed more around it.
  const shown = [...last.matchAll(/PASS|FAIL/g)].at(-1)?.[0] ?? ''
  return { passed: /"code":0/.test(last) && shown === 'PASS', shown }
}

async function run() {
  $('go').disabled = true
  $('s-state').textContent = 'running'
  const start = now()
  let t = now()
  const token = await turnstileToken()
  line('ok', 'Passed Turnstile, invisibly', took(t))

  t = now()
  const parent = await api('/api/agents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  })
  line('ok', `Created ${parent.name}, an agent with its own Linux`, took(t))

  t = now()
  const setup = await ask(parent.id, SETUP)
  const before = verdict(setup)
  line(
    before.passed ? 'fail' : 'ok',
    `${parent.name} wrote /data/proj; its test says ${before.shown || '(nothing)'}${before.passed ? ', not broken as it should be' : ', broken as it should be'}`,
    took(t),
  )

  const forks = []
  for (const [label] of FIXES) {
    t = now()
    const fork = await api(`/api/agents/${parent.id}/fork`, { method: 'POST' })
    forks.push({ ...fork, label })
    line(
      'ok',
      `Forked ${parent.name} into ${fork.name}: its conversation, and its Linux's disk, memory and processes from one instant`,
      took(t),
    )
  }

  t = now()
  // One fork at a time, each asleep before the next wakes: machines of one
  // class can share an isolate's 128 MB, so two awake 64 MiB guests may not fit.
  line('info', 'Each fork tries a different fix, one after another')
  const tries = []
  for (const [i, fork] of forks.entries()) {
    const t0 = now()
    let tried
    try {
      const events = await ask(fork.id, fix(FIXES[i][1]))
      tried = { fork, ...verdict(events), time: took(t0) }
    } catch (error) {
      tried = { fork, passed: false, shown: error.message, time: took(t0) }
    }
    tries.push(tried)
    line(
      tried.passed ? 'ok' : 'fail',
      `${fork.name} tried "${FIXES[i][1]}": its test says ${tried.shown || '(nothing)'}`,
      tried.time,
    )
    await rest(fork.id)
  }
  line('info', 'The three fixes, one after another', took(t))

  const kept = tries.find((tried) => tried.passed)
  t = now()
  for (const tried of tries) {
    if (tried === kept) continue
    await api(`/api/agents/${tried.fork.id}`, { method: 'DELETE' })
  }
  if (kept) {
    line(
      'ok',
      `Kept ${kept.fork.name}, whose test passes; deleted the other ${tries.length - 1} forks and their machines`,
      took(t),
    )
    note(`Open it: ${location.origin}/#${kept.fork.id}`, 'hi')
  } else {
    line('fail', 'No fork passed; all three were deleted', took(t))
  }
  line(
    'info',
    `${parent.name} stays as it was, still broken; everything is deleted 15 minutes after it was made`,
  )
  line('ok', 'All of it', took(start))
  $('s-state').textContent = 'done'
}

async function main() {
  config = await (await fetch('/api/config')).json()
  note(
    'An agent writes a small project whose test fails. It is forked three times: each fork gets its conversation and a copy of its Linux, files, memory and processes, from one instant. Each fork tries a different fix, and the fork whose test passes is kept.',
    'dim',
  )
  const button = Object.assign(document.createElement('button'), {
    id: 'go',
    textContent: 'run it',
  })
  button.onclick = () =>
    run().catch((error) => {
      line('fail', String(error.message ?? error))
      $('s-state').textContent = 'failed'
    })
  $('log').append(button)
  if (location.hash === '#run') button.click()
}

main()
