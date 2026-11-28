// SPDX-License-Identifier: Apache-2.0
/** Bun and Deno projects run all application code on their own installed runtime. */
import { nodeProject } from '../node-project.ts'
import bunLock from './bun/package-lock.json'
import bunManifest from './bun/package.json'
import denoLock from './deno/package-lock.json'
import denoManifest from './deno/package.json'

const handler = `export function respond(request: Request): Response {
  if (new URL(request.url).pathname !== '/') return new Response('Missing route', { status: 404 })
  return Response.json({ message: 'Ready to edit' })
}
`
const checks = `  const result = await respond(new Request('http://localhost/')).json()
  if (result.message !== 'Ready to edit') throw new Error('Unexpected project response')
  if (respond(new Request('http://localhost/other')).status !== 404) throw new Error('Missing-route status')
`
const runtimes = {
  bun: {
    manifest: bunManifest, lock: bunLock,
    listen: "Bun.serve({ hostname: '127.0.0.1', port: Number(Bun.env.PORT ?? 3000), fetch: respond })",
    test: `import { test } from 'bun:test'\nimport { respond } from './app'\n\ntest('the project routes answer', async () => {\n${checks}})\n`,
  },
  deno: {
    manifest: denoManifest, lock: denoLock,
    listen: "Deno.serve({ hostname: '127.0.0.1', port: Number(Deno.env.get('PORT') ?? 3000) }, respond)",
    test: `import { respond } from './app.ts'\n\nDeno.test('the project routes answer', async () => {\n${checks}})\n`,
  },
}

export function jsRuntimeProject(name: string, image?: string) {
  if (name !== 'bun' && name !== 'deno') return
  const { manifest, lock, listen, test } = runtimes[name]
  return nodeProject(name, {
    'package.json': JSON.stringify(manifest),
    'package-lock.json': JSON.stringify(lock),
    'app.ts': `${handler}\nif (import.meta.main) ${listen}\n`,
    'app.test.ts': test,
    'AGENTS.md': [
      `# ${name === 'bun' ? 'Bun' : 'Deno'} project`, '',
      'Edit `app.ts` to change the JSON response. The watched development server serves port 3000.',
      `Run \`npm run dev\` to serve, \`npm test\` to test and \`npm run build\` to check the project with the pinned ${name} runtime.`,
      '',
    ].join('\n'),
  }, 'npm run build', 3000, image)
}
