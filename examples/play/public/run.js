// SPDX-License-Identifier: Apache-2.0
/**
 * The Run button, for any web page: add
 *   <script src="https://play.hermitbox.dev/run.js" defer></script>
 * and mark a code block with `data-hermitbox-run`:
 *   <pre data-hermitbox-run><code>uname -a</code></pre>
 * Each marked block gets a Run button. A click opens a small frame from the playground below the
 * block; the frame asks Turnstile, runs the block's text with `sh` in a throwaway sandbox (no
 * network, small limits, deleted after the run) and shows what it printed. The page itself never
 * talks to Hermitbox and holds no key.
 */
;(() => {
  const script = document.currentScript
  const origin = new URL(script.src).origin

  function frameFor(block, button) {
    const frame = document.createElement('iframe')
    frame.src = `${origin}/embed.html`
    frame.title = 'Hermitbox run'
    frame.loading = 'lazy'
    frame.style.cssText =
      'display:block;width:100%;height:120px;border:1px solid #d9d9d2;border-radius:6px;margin:8px 0;background:transparent'
    window.addEventListener('message', (event) => {
      if (event.source !== frame.contentWindow || event.origin !== origin)
        return
      const message = event.data ?? {}
      if (message.type === 'hermitbox-run:ready')
        frame.contentWindow.postMessage(
          { type: 'hermitbox-run:code', code: block.textContent ?? '' },
          origin,
        )
      if (message.type === 'hermitbox-run:height')
        frame.style.height = `${Math.min(Math.max(message.height, 80), 600)}px`
      if (message.type === 'hermitbox-run:done') button.disabled = false
    })
    return frame
  }

  function decorate(block) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = 'Run'
    button.style.cssText =
      'font:inherit;margin:4px 0;padding:4px 12px;border:1px solid #2f5d50;border-radius:6px;background:#2f5d50;color:#fff;cursor:pointer'
    let frame
    button.addEventListener('click', () => {
      button.disabled = true
      frame?.remove()
      frame = frameFor(block, button)
      button.after(frame)
    })
    block.after(button)
  }

  for (const block of document.querySelectorAll('pre[data-hermitbox-run]'))
    decorate(block)
})()
