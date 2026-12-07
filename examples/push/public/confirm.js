// SPDX-License-Identifier: AGPL-3.0-only
// The confirm page: one Turnstile check, then the waiting push goes on.
const [, , name, code] = location.pathname.split('/')
const say = document.getElementById('say')
async function send(token) {
  const answer = await fetch('/api/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, code, token }),
  })
  const result = await answer.json().catch(() => ({}))
  if (answer.ok) {
    say.textContent =
      'Done. Go back to your terminal: your preview is on its way.'
    say.className = 'done'
    document.getElementById('check').remove()
  } else
    say.textContent =
      result.error ?? 'That did not work. Push again for a new link.'
}
const { siteKey } = await (await fetch('/api/config')).json()
const start = () =>
  window.turnstile.render('#check', {
    sitekey: siteKey,
    callback: send,
    theme: 'dark',
  })
if (window.turnstile) start()
else window.addEventListener('load', start)
