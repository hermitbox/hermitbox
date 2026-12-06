// SPDX-License-Identifier: Apache-2.0
/**
 * The frame a Run button opens (`run.js`): it takes the code from the page that embeds it, asks
 * Turnstile, sends both to the playground's `/api/run`, and shows what the code printed and how
 * long each step took. It tells the embedding page only its height and when it is done.
 */

const log = document.getElementById('log')
const event = document.getElementById('event')
let code
let token
const now = () => performance.now()

const REFUSALS = {
  full: 'every playground sandbox is in use; try again in a few minutes',
  rate_limited: 'this address has used its runs for now; try again later',
}

function took(ms) {
  return ms < 1000
    ? `${Math.max(1, Math.round(ms))} ms`
    : `${(ms / 1000).toFixed(2)} s`
}

/** Appends one line: `[  OK  ]` or `[FAILED]`, the text, and its time, dim. */
function line(text, { state, ms, className } = {}) {
  const row = document.createElement('div')
  if (state) {
    const mark = document.createElement('span')
    mark.className = state === 'ok' ? 'ok' : 'err'
    mark.textContent = state === 'ok' ? '  OK  ' : 'FAILED'
    row.append('[', mark, '] ')
  }
  const body = document.createElement('span')
  if (className) body.className = className
  body.textContent = text
  row.append(body)
  if (ms !== undefined) {
    const time = document.createElement('span')
    time.className = 'dim'
    time.textContent = ` (${took(ms)})`
    row.append(time)
  }
  log.append(row)
  resize()
}

function tellParent(message) {
  window.parent.postMessage(message, '*')
}

function resize() {
  tellParent({
    type: 'hermitbox-run:height',
    height: document.documentElement.scrollHeight,
  })
}

async function run() {
  if (code === undefined || token === undefined) return
  event.textContent = 'running…'
  try {
    const response = await fetch('/api/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, token }),
    })
    const result = await response.json()
    if (!response.ok)
      throw new Error(
        result.error?.code === 'full' && result.error.details?.retryAfterS
          ? `every playground sandbox is in use; one frees within ${Math.ceil(result.error.details.retryAfterS / 60)} min`
          : (REFUSALS[result.error?.code] ??
              result.error?.message ??
              'the run failed'),
      )
    const { makeMs, runMs, deleteMs } = result.timings
    line('Created a sandbox: no network, small limits', {
      state: 'ok',
      ms: makeMs,
    })
    const printed = result.stdout + result.stderr
    if (printed) line(printed.replace(/\n$/, ''))
    line(
      result.timedOut
        ? 'Stopped at the time limit'
        : `Ran it with sh, exit ${result.code}${result.truncated ? ', output cut short' : ''}`,
      { state: result.timedOut || result.code ? 'failed' : 'ok', ms: runMs },
    )
    line('Deleted the sandbox', { state: 'ok', ms: deleteMs })
    event.textContent = `done in ${took(makeMs + runMs + deleteMs)}`
  } catch (error) {
    line(error.message, { state: 'failed' })
    event.textContent = error.message
  }
  resize()
  tellParent({ type: 'hermitbox-run:done' })
}

window.addEventListener('message', (event) => {
  if (event.source !== window.parent) return
  if (event.data?.type !== 'hermitbox-run:code') return
  if (typeof event.data.code !== 'string') return
  code = event.data.code
  run()
})

async function main() {
  const config = await (await fetch('/api/config')).json()
  const asked = now()
  // The callback exists before Turnstile's script is added, so it can't load first.
  window.playTurnstileLoaded = () => {
    window.turnstile.render('#human-check', {
      sitekey: config.turnstileSiteKey,
      appearance: 'interaction-only',
      callback: (value) => {
        token = value
        line('Checked you are a person', { state: 'ok', ms: now() - asked })
        run()
      },
    })
    resize()
  }
  const turnstile = document.createElement('script')
  turnstile.src =
    'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=playTurnstileLoaded'
  turnstile.async = true
  document.head.append(turnstile)
  tellParent({ type: 'hermitbox-run:ready' })
  resize()
}

main()
