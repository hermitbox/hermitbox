// SPDX-License-Identifier: Apache-2.0
import { chromium } from 'playwright-core'

export function startBrowser(executablePath, env) {
  return chromium.launch({ executablePath, env, headless: true, chromiumSandbox: true })
}
export async function scenario(browser, pageURL) {
  const page = await browser.newPage({ viewport: { width: 640, height: 360 } })
  try {
    await page.goto(pageURL, { waitUntil: 'load' })
    await page.getByRole('button').click()
    return {
      heading: await page.getByRole('heading').textContent(),
      count: await page.locator('output').textContent(),
      screenshot: (await page.screenshot()).toString('base64'),
    }
  } finally {
    await page.close()
  }
}
