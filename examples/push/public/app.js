// SPDX-License-Identifier: AGPL-3.0-only
// The first screen: a fresh remote name in the push line, and the copy buttons.
const push = document.getElementById('push')
// The remote's address is kept on one line; the line wraps around it.
const line = (name) => {
  const remote = document.createElement('span')
  remote.className = 'remote'
  remote.textContent = `${location.origin}/${name}`
  push.replaceChildren('git push ', remote, ' main')
}
try {
  const { name } = await (await fetch('/api/name')).json()
  line(name)
} catch {
  line('your-name')
}
for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', async () => {
    const text = button.dataset.copy
      .split(' ')
      .map((id) => document.getElementById(id).textContent)
      .join('\n')
    await navigator.clipboard.writeText(text).catch(() => undefined)
    button.textContent = 'copied'
    setTimeout(() => {
      button.textContent = 'copy'
    }, 1500)
  })
}
