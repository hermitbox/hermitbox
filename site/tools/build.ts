// SPDX-License-Identifier: AGPL-3.0-only
/** Build with the maintained generator, check all pages/links and export a file-readable review.
 * Parts (tools/): sources.ts owns canonical parity; settings.ts owns version/address;
 * html.ts owns parsed links/export; artifact.ts owns hashes/provenance; notices.ts retains legal text;
 * llms.ts writes llms.txt, llms-full.txt and each page's Markdown twin; design.ts checks the vendored
 * design system; logos.ts makes and checks the sidebar's product logos; publish.ts owns immutable
 * exports; browser.ts checks the built pages in headless Chromium;
 * build.ts orchestrates checks. This command never publishes. */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileDigests, sourceGit } from './artifact.ts'
import { checkDesignSystem } from './design.ts'
import {
  checkLinks,
  files,
  offlineHtml,
  type Page,
  rewriteSourceLinks,
} from './html.ts'
import { writeLlms } from './llms.ts'
import { checkLogos } from './logos.ts'
import { writeNotices } from './notices.ts'
import { address, base, dirName, version } from './settings.ts'
import { root, site } from './sources.ts'

checkLogos()
rmSync(join(site, '.astro/collections'), { recursive: true, force: true })
rmSync(join(site, 'dist'), { recursive: true, force: true })
rmSync(join(site, 'review'), { recursive: true, force: true })
const child = Bun.spawn(['bun', 'run', 'build'], {
  cwd: site,
  env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' },
  stdout: 'inherit',
  stderr: 'inherit',
})
if (await child.exited) throw new Error('Static site build failed')
const directory = join(site, 'dist', dirName)
const pages: Page[] = JSON.parse(
  readFileSync(join(site, '.build/sources.json'), 'utf8'),
)
rewriteSourceLinks(directory, pages)
writeNotices(directory)
writeLlms(directory, pages, sourceGit(root, 'rev-parse', 'HEAD'))
checkDesignSystem(directory)
const count = checkLinks(directory)
const review = join(site, 'review')
cpSync(directory, review, { recursive: true, dereference: false })
for (const file of files(review).filter((file) => file.endsWith('.html'))) {
  const path = join(review, file)
  writeFileSync(path, offlineHtml(readFileSync(path, 'utf8'), file))
}
checkLinks(review)
mkdirSync(join(site, '.build'), { recursive: true })
writeFileSync(
  join(site, '.build/build.json'),
  JSON.stringify({
    version,
    base,
    pages: count,
    address: address.configured,
    commit: sourceGit(root, 'rev-parse', 'HEAD'),
    files: fileDigests(directory),
  }),
)
console.log(
  `Site: ${pages.length} canonical pages; ${count} HTML documents; local links and anchors pass; file review exported`,
)
