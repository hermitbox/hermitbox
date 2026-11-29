// SPDX-License-Identifier: AGPL-3.0-only
/** The two JS projects drive their own editable page in a sandboxed Chromium process. */
import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { builtinTemplate } from '../src/builtin-template.ts'

for (const name of ['playwright', 'puppeteer']) {
  test(`${name} warms a pinned browser and runs it as an ordinary user`, () => {
    const plan = builtinTemplate(name)
    expect(plan?.name).toBe(name)
    if (!plan?.files) throw new Error('Missing browser project')
    expect(plan.user).toBe('1000:1000')
    expect(plan.require).toContain('browser-sandbox')
    expect(plan.files['scenario.mjs']).toContain(`${name}-core`)
    expect(plan.files['page.html']).toContain('<button')
    expect(plan.files['browser.json']).toContain('sha256')
    expect(plan.preview?.port).toBe(8000)
  })
}

test('the browser sample stays on its exposed port with either mounted URL', () => {
  const html = builtinTemplate('playwright')?.files?.['index.html']
  if (!html) throw Error('Missing browser project page')
  const script = html.match(/<script type="module">([\s\S]+?)<\/script>/)?.[1]
  if (!script) throw Error('Missing browser project script')
  for (const path of [
    '/',
    '/sandboxes/box/ports/8000',
    '/sandboxes/box/ports/8000/',
  ]) {
    const location = new URL(path, 'https://preview.test')
    const link = { href: new URL('./page', location).href }
    runInNewContext(script, {
      location,
      URL,
      document: {
        querySelector: (name: string) =>
          name === 'a' ? link : { addEventListener() {} },
      },
    })
    expect(new URL(link.href).pathname).toBe(`${path.replace(/\/$/, '')}/page`)
  }
})

test('browser-use attaches its Python SDK to a confined local browser', () => {
  const plan = builtinTemplate('browser-use')
  expect(plan?.name).toBe('browser-use')
  expect(plan?.user).toBe('1000:1000')
  expect(plan?.require).toContain('browser-sandbox')
  expect(plan?.files?.['scenario.py']).toContain(
    'from browser_use import Browser',
  )
  expect(plan?.files?.['requirements.txt']).toContain(
    'browser-use==1.0.8 --hash=sha256:',
  )
})
