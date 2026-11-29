// SPDX-License-Identifier: AGPL-3.0-only
// Copy buttons (`data-copy-text`): "copied" only after the clipboard took the text. When it refuses,
// the full text replaces the button's neighbouring code or quote, selected, to copy by hand. The
// design system's own bindCopy reports success either way, so it is not used. One listener on the
// document serves every button, including those on pages the client router swaps in.
document.addEventListener('click', async (event) => {
  const button = event.target.closest?.('[data-copy-text]')
  if (!button) return
  const text = button.dataset.copyText ?? ''
  const label = button.querySelector('span') ?? button
  const before = label.textContent
  const show = (word, copied) => {
    if (copied) button.setAttribute('data-copied', '')
    label.textContent = word
    setTimeout(() => {
      button.removeAttribute('data-copied')
      label.textContent = before
    }, 2000)
  }
  try {
    await navigator.clipboard.writeText(text)
    show('copied', true)
  } catch {
    const shown =
      button.closest('.hb-frame')?.querySelector('pre code') ??
      button.parentElement?.querySelector('code, q')
    if (shown) {
      shown.textContent = text
      const range = document.createRange()
      range.selectNodeContents(shown)
      getSelection()?.removeAllRanges()
      getSelection()?.addRange(range)
    }
    show('copy by hand', false)
  }
})
