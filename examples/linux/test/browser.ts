// SPDX-License-Identifier: Apache-2.0
/**
 * Tries the page in a real browser (Playwright's Chromium): boots the
 * machine, runs commands in its shell, saves it, opens the link in a second,
 * separate browser and checks that the copy has the first machine's file
 * and its still-running shell variable. Screenshots go to the directory
 * given second, at deviceScaleFactor 2.
 *
 *   bun examples/linux/test/browser.ts http://localhost:8788 /tmp/shots
 *
 * Not part of `bun test`: it needs a browser and a running page.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { type Browser, chromium, type Page } from 'playwright'

const base = process.argv[2] ?? 'http://localhost:8788'
const shots = process.argv[3]
const BOOT_MS = 120_000
if (shots) mkdirSync(shots, { recursive: true })

async function screen(page: Page, name: string) {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) })
}

/** The terminal's visible text, from xterm's accessibility tree. */
async function terminalText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const rows = document.querySelectorAll('.xterm-rows > div')
    return [...rows].map((row) => row.textContent ?? '').join('\n')
  })
}

async function waitForText(page: Page, text: string, timeout = 60_000) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    if ((await terminalText(page)).includes(text)) return
    await page.waitForTimeout(250)
  }
  throw new Error(
    `terminal never showed ${JSON.stringify(text)}:\n${await terminalText(page)}`,
  )
}

async function type(page: Page, line: string) {
  await page.locator('.xterm-helper-textarea').focus()
  await page.keyboard.type(line, { delay: 5 })
  await page.keyboard.press('Enter')
}

async function open(browser: Browser, url: string) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    deviceScaleFactor: 2,
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.goto(url)
  return { page, errors }
}

const browser = await chromium.launch()
try {
  const first = await open(browser, base)
  const started = Date.now()
  await first.page.waitForFunction(
    () => document.getElementById('status')?.dataset.kind === 'ok',
    null,
    { timeout: BOOT_MS },
  )
  console.log(
    `booted in ${Date.now() - started} ms: ${await first.page.textContent('#status')}`,
  )
  await waitForText(first.page, '⇒')
  await first.page.waitForTimeout(1000)
  const marker = `fork-${Date.now()}`
  await type(
    first.page,
    `echo ${marker} > note.txt; export SHELLVAR=${marker}; uname -sm; cat /etc/alpine-release`,
  )
  await waitForText(first.page, 'Linux aarch64')
  await screen(first.page, '1-booted')

  await first.page.click('#save')
  await first.page.waitForFunction(
    () =>
      !document.getElementById('share')?.hidden ||
      document.getElementById('status')?.dataset.kind === 'error',
    null,
    { timeout: 120_000 },
  )
  if (await first.page.isHidden('#share')) {
    throw new Error(
      `not saved: ${await first.page.textContent('#status')}\n${first.errors.join('\n')}`,
    )
  }
  const link = await first.page.inputValue('#link')
  console.log(`saved: ${await first.page.textContent('#status')} -> ${link}`)
  await screen(first.page, '2-saved')

  // The first machine keeps running after the save.
  await type(first.page, 'echo still-$((40+2))')
  await waitForText(first.page, 'still-42')

  const second = await open(browser, link)
  const resumed = Date.now()
  await second.page.waitForFunction(
    () => document.getElementById('status')?.dataset.kind === 'ok',
    null,
    { timeout: BOOT_MS },
  )
  console.log(
    `resumed in ${Date.now() - resumed} ms: ${await second.page.textContent('#status')}`,
  )
  await type(second.page, 'cat note.txt; echo "var=$SHELLVAR"')
  await waitForText(second.page, `var=${marker}`)
  const text = await terminalText(second.page)
  if (!text.split('\n').some((line) => line.trim() === marker)) {
    throw new Error(`the copy has no note.txt:\n${text}`)
  }
  await screen(second.page, '3-forked')
  console.log('the copy has the file and the shell variable')

  const missing = await open(browser, `${base}/m/aaaaaaaaaaaaaaaaaaaaaaaaaa`)
  await missing.page.waitForFunction(
    () => document.getElementById('status')?.dataset.kind === 'ok',
    null,
    { timeout: BOOT_MS },
  )
  await waitForText(missing.page, 'expired')
  console.log('an unknown link boots a fresh machine and says why')

  const errors = [...first.errors, ...second.errors].filter(
    (e) => !e.includes('turnstile') && !e.includes('challenges.cloudflare.com'),
  )
  if (errors.length) console.log(`page errors:\n${errors.join('\n')}`)
} finally {
  await browser.close()
}
