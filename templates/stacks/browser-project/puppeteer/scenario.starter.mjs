// SPDX-License-Identifier: Apache-2.0
import puppeteer from 'puppeteer-core'

export function startBrowser(executablePath, env) {
  return puppeteer.launch({ executablePath, env, pipe: true, headless: 'shell' })
}
export async function scenario(browser, pageURL) {
  const page = await browser.newPage()
  try {
    await page.setViewport({ width: 640, height: 360 })
    await page.goto(pageURL, { waitUntil: 'load' })
    await page.locator('button').click()
    return {
      heading: await page.$eval('h1', (element) => element.textContent),
      count: await page.$eval('output', (element) => element.textContent),
      screenshot: Buffer.from(await page.screenshot()).toString('base64'),
    }
  } finally {
    await page.close()
  }
}
