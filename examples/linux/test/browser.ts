// SPDX-License-Identifier: Apache-2.0
/**
 * Tries the page in a real browser (Playwright's Chromium), command by
 * command: boots, snapshots, breaks the machine and rewinds it, forks it
 * into a split and closes the fork, puts it to sleep and wakes it with a
 * key, shares it and opens the link in a second, separate browser, which
 * must have the first machine's file and shell variable. Then an unknown
 * link, and the page at phone size. Screenshots go to the directory given
 * second, at deviceScaleFactor 2.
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

/** A pane's visible text, from xterm's rows. */
async function paneText(page: Page, pane = 0): Promise<string> {
  return page.evaluate((pane) => {
    const el = document.querySelectorAll('.pane')[pane]
    if (!el) return ''
    const rows = el.querySelectorAll('.xterm-rows > div')
    return [...rows].map((row) => row.textContent ?? '').join('\n')
  }, pane)
}

async function waitFor(page: Page, text: string, pane = 0, timeout = 60_000) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    if ((await paneText(page, pane)).includes(text)) return
    await page.waitForTimeout(150)
  }
  throw new Error(
    `pane ${pane} never showed ${JSON.stringify(text)}:\n${await paneText(page, pane)}`,
  )
}

async function type(page: Page, line: string, pane = 0) {
  await page
    .locator('.pane')
    .nth(pane)
    .locator('.xterm-helper-textarea')
    .focus()
  await page.keyboard.type(line, { delay: 3 })
  await page.keyboard.press('Enter')
}

/** Types `line` and waits for `want`, which must be output, not the line typed. */
async function run(page: Page, line: string, want: string, pane = 0) {
  const started = Date.now()
  await type(page, line, pane)
  await waitFor(page, want, pane)
  console.log(`${line} -> ${Date.now() - started} ms`)
}

async function open(
  browser: Browser,
  url: string,
  viewport = { width: 1280, height: 800 },
) {
  const context = await browser.newContext({
    viewport,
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
  const { page } = first
  const started = Date.now()
  await waitFor(page, 'help to sleep', 0, BOOT_MS)
  await waitFor(page, 'hermitbox:~#')
  console.log(`booted in ${Date.now() - started} ms`)
  await screen(page, '1-booted')

  const marker = `m${Date.now()}`
  await run(
    page,
    `echo ${marker} > note.txt; export SHELLVAR=${marker}; grep ^NAME /etc/os-release`,
    'NAME="Hermitbox Linux"',
  )
  await run(page, 'help', 'try:')
  await run(page, 'snapshot before', 'Saved snapshot before')
  await run(page, 'rm -rf /bin /sbin; ls', 'not found')
  await run(page, 'rewind before', 'Rewound m1 to before')
  await run(page, 'ls /bin | grep -c . ; echo r$((1))ok', 'r1ok')
  await run(page, 'snapshots', 'boot')
  await screen(page, '2-rewound')

  await run(page, 'fork', 'Forked m1 into m2')
  await waitFor(page, 'From here they are two machines', 1)
  await run(page, 'echo f$((2))ork; cat note.txt', 'f2ork', 1)
  await waitFor(page, marker, 1)
  await screen(page, '3-forked')
  await type(page, 'exit', 1)
  await page.waitForFunction(
    () => document.querySelectorAll('.pane').length === 1,
  )
  console.log('exit closed the fork')

  await run(page, 'hbx sleep', 'press any key to wake it')
  await screen(page, '4-asleep')
  await page.locator('.pane').first().locator('.xterm-helper-textarea').focus()
  await page.keyboard.type('e')
  await waitFor(page, 'Woke m1 on your key')
  await page.keyboard.press('Backspace')
  await run(page, 'echo "var=$SHELLVAR"', `var=${marker}`)
  await screen(page, '5-woke')

  await run(page, 'share', 'kept 7 days')
  const link = (await paneText(page)).match(
    /https?:\/\/\S+\/m\/[a-z0-9]{26}/,
  )?.[0]
  if (!link)
    throw new Error(
      `no link:\n${await paneText(page)}\n${first.errors.join('\n')}`,
    )
  console.log(`shared: ${link}`)
  await screen(page, '6-shared')
  await run(page, 'echo still-$((40+2))', 'still-42')

  const second = await open(browser, link)
  const resumed = Date.now()
  await waitFor(second.page, 'your own copy', 0, BOOT_MS)
  console.log(`resumed in ${Date.now() - resumed} ms`)
  await run(second.page, 'cat note.txt; echo "var=$SHELLVAR"', `var=${marker}`)
  const text = await paneText(second.page)
  if (!text.split('\n').some((line) => line.trim() === marker)) {
    throw new Error(`the copy has no note.txt:\n${text}`)
  }
  await screen(second.page, '7-copy')
  console.log('the copy has the file and the shell variable')

  const missing = await open(browser, `${base}/m/aaaaaaaaaaaaaaaaaaaaaaaaaa`)
  await waitFor(missing.page, 'expired', 0, BOOT_MS)
  await waitFor(missing.page, 'help to sleep', 0, BOOT_MS)
  console.log('an unknown link boots a fresh machine and says why')

  const phone = await open(browser, base, { width: 390, height: 760 })
  await waitFor(phone.page, 'help to sleep', 0, BOOT_MS)
  await run(phone.page, 'fork', 'Forked m1 into m2')
  await waitFor(phone.page, 'From here', 1)
  const wide = await phone.page.evaluate(
    () => document.documentElement.scrollWidth > innerWidth,
  )
  if (wide) throw new Error('the page scrolls sideways at phone width')
  await screen(phone.page, '8-phone')
  console.log('phone: fits, and a fork stacks under the first machine')

  // The unknown link's download answers 404, as it should.
  missing.errors = missing.errors.filter((e) => !e.includes('status of 404'))
  const errors = [first, second, missing, phone]
    .flatMap((p) => p.errors)
    .filter((e) => !/turnstile|challenges\.cloudflare\.com/i.test(e))
  if (errors.length) throw new Error(`page errors:\n${errors.join('\n')}`)
} finally {
  await browser.close()
}
