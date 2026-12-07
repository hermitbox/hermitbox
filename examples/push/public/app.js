// SPDX-License-Identifier: AGPL-3.0-only
// The first screen: a fresh remote name in the push line, and the copy buttons.
const push = document.getElementById('push')
try {
  const { name } = await (await fetch('/api/name')).json()
  push.textContent = `git push ${location.origin}/${name} main`
} catch {
  push.textContent = `git push ${location.origin}/your-name main`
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
