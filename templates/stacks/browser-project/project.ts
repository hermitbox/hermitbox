// SPDX-License-Identifier: Apache-2.0
/** Drive a fixed project page with an actual ordinary-user, sandboxed headless browser. */
import { stackArchive } from '../archive-inputs.ts'
import type { TemplateOptions } from '../../../sdk/typescript/src/index.ts'
import { nodeProject } from '../node-project.ts'
import packageRuntime from '../services/package-runtime.cjs' with { type: 'text' }
import dev from './dev.starter.mjs' with { type: 'text' }
import index from './index.html.txt' with { type: 'text' }
import libraries from './libraries.json'
import page from './page.html.txt' with { type: 'text' }
import playwrightLock from './playwright/package-lock.json'
import playwrightManifest from './playwright/package.json'
import playwright from './playwright/scenario.starter.mjs' with { type: 'text' }
import prepare from './prepare.starter.cjs' with { type: 'text' }
import puppeteerLock from './puppeteer/package-lock.json'
import puppeteerManifest from './puppeteer/package.json'
import puppeteer from './puppeteer/scenario.starter.mjs' with { type: 'text' }
const projects = {
  playwright: {
    label: 'Playwright',
    manifest: playwrightManifest,
    lock: playwrightLock,
    scenario: playwright,
  },
  puppeteer: { label: 'Puppeteer', manifest: puppeteerManifest, lock: puppeteerLock, scenario: puppeteer },
}
export function browserProject(name: keyof typeof projects, image?: string) {
  const project = projects[name]
  const base = nodeProject(
    name,
    {
      'package.json': JSON.stringify(project.manifest),
      'package-lock.json': JSON.stringify(project.lock),
      'page.html': page,
      'index.html': index.replaceAll('Browser project', project.label + ' browser project'),
      'dev.mjs': dev,
      'scenario.mjs': project.scenario,
      'prepare.cjs': prepare,
      'package-runtime.cjs': packageRuntime,
      'browser.json': JSON.stringify(stackArchive('headless-shell')),
      'libraries.json': JSON.stringify(libraries),
      'fonts.conf':
        '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig><dir>/data/.hermitbox-browser/system/usr/share/fonts</dir><cachedir>/tmp/hermitbox-fontcache</cachedir></fontconfig>\n',
      'AGENTS.md': [
        '# ' + project.label + ' browser project',
        '',
        'Edit page.html and run the browser test in the preview. The scenario opens the project page, clicks its button, reads the updated counter and captures a screenshot. Change scenario.mjs to change those steps.',
        'The node must support the Chromium sandbox guarantee. The project runs Chromium as UID 1000 inside its own sandbox.',
        'Start with node --watch dev.mjs. The port-8000 preview has the interactive test and a link to the sample page. With the app running, POST /run to exercise the actual scenario. Build-check with node --check scenario.mjs and node --check dev.mjs.',
        '',
      ].join('\n'),
    },
    'node --check dev.mjs && node --check scenario.mjs',
    8000,
    image,
  )
  return {
    ...base,
    user: '1000:1000',
    require: ['browser-sandbox'],
    run: [base.run[0]!, 'node --use-env-proxy --use-system-ca prepare.cjs'],
    start: 'exec node --watch dev.mjs',
  } satisfies TemplateOptions
}
