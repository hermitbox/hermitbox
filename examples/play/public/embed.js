// SPDX-License-Identifier: Apache-2.0
/**
 * The frame a Run button opens (`run.js`): it takes the code from the page that embeds it, asks
 * Turnstile, sends both to the playground's `/api/run`, and shows what the code printed and how
 * long each step took. It tells the embedding page only its height and when it is done.
 */

const status = document.getElementById('status')
const output = document.getElementById('output')
let code
let token

const REFUSALS = {
  full: 'Every playground sandbox is in use. Try again in a minute.',
  no_room: 'The playground host is full right now. Try again in a minute.',
  rate_limited: 'This address has used its runs for now. Try again later.',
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
  status.textContent = 'Running…'
  resize()
  try {
    const response = await fetch('/api/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, token }),
    })
    const result = await response.json()
    if (!response.ok)
      throw new Error(
        REFUSALS[result.error?.code] ??
          result.error?.message ??
          'The run failed',
      )
    output.textContent = result.stdout + result.stderr || '(it printed nothing)'
    output.hidden = false
    const { makeMs, runMs, deleteMs } = result.timings
    const ending = result.timedOut
      ? 'stopped at the time limit'
      : `exit ${result.code}`
    status.textContent = `${ending} · sandbox made in ${makeMs} ms, ran in ${runMs} ms, deleted in ${deleteMs} ms${result.truncated ? ' · output cut short' : ''}`
  } catch (error) {
    status.textContent = error.message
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
  // The callback exists before Turnstile's script is added, so it can't load first.
  window.playTurnstileLoaded = () => {
    window.turnstile.render('#human-check', {
      sitekey: config.turnstileSiteKey,
      size: 'flexible',
      callback: (value) => {
        token = value
        document.getElementById('human-check').hidden = true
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
