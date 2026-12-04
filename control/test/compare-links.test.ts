// SPDX-License-Identifier: AGPL-3.0-only
/** The capability page is evidence, not an unverified feature list. The existing E2E suite wraps
 * curl for live links and filesystem stat for local implementation links. */
import { expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { MINUTE_MS } from '../src/durations.ts'

test(
  'every capability page link resolves',
  async () => {
    const page = 'docs/reference/capabilities.md'
    const document = readFileSync(page, 'utf8')
    const links = [
      ...new Set(
        [...document.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1] as string),
      ),
    ]
    const results: { url: string; checkedAt: string; ok: boolean }[] = []
    const pending = [...links]
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (pending.length) {
          const url = pending.shift()
          if (!url) break
          let ok: boolean
          if (url.startsWith('https://')) {
            const child = Bun.spawn(
              [
                '/usr/bin/curl',
                '--config',
                '.github/download.curlrc',
                '--fail',
                '--silent',
                '--show-error',
                '--location',
                '--output',
                '/dev/null',
                url,
              ],
              { stdout: 'ignore', stderr: 'pipe' },
            )
            await new Response(child.stderr).text()
            ok = (await child.exited) === 0
          }
          // A relative link resolves from the page's own directory, as a reader's does.
          else ok = existsSync(resolve(dirname(page), url.split('#')[0] ?? ''))
          results.push({ url, checkedAt: new Date().toISOString(), ok })
        }
      }),
    )
    writeFileSync(
      process.env.HERMITBOX_COMPARE_LINKS ??
        '/tmp/hermitbox-compare-links.json',
      `${JSON.stringify(results, null, 2)}\n`,
    )
    expect(results.filter((r) => !r.ok).map((r) => r.url)).toEqual([])
    for (const line of document
      .split('\n')
      .filter(
        (line) =>
          line.startsWith('| ') &&
          !line.startsWith('| ---') &&
          !line.startsWith('| Capability'),
      )) {
      const cells = line.split('|').slice(2, -1)
      expect(cells).toHaveLength(1)
      expect(cells.every((cell) => /\]\([^)]+\)/.test(cell))).toBe(true)
    }
  },
  8 * MINUTE_MS,
)
