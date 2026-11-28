// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import puppeteer from 'puppeteer-core'

const run = promisify(execFile)

export function startBrowser(executablePath, env) {
  return puppeteer.launch({
    executablePath,
    env,
    headless: 'shell',
    args: ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'],
  })
}

export async function scenario(browser, pageURL) {
  const { stdout } = await run('.venv/bin/python', ['scenario.py', browser.wsEndpoint(), pageURL], {
    timeout: 45000,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, BH_TELEMETRY: '0', ANONYMIZED_TELEMETRY: 'false', HOME: '/data' },
  })
  return JSON.parse(stdout)
}
