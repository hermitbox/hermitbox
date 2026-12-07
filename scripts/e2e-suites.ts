// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Classifies and shards control/e2e and cli/e2e test suites for CI acceptance:
 * - CORE_E2E (platform tests + four representative stack families) runs on every change that
 *   reaches acceptance.
 * - EXTENDED_STACK_E2E (remaining 27 stack suites) and CODING_AGENT_E2E (4 sharded coding-agent
 *   suites) run nightly, before releases, and whenever their own files change.
 * - DEDICATED_E2E names the suites invoked directly by the tiers job or Hetzner smoke runs.
 *
 * Not for running tests itself (`ci-acceptance.yml` invokes `bun test` with the selected list).
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'

export const CORE_E2E = [
  'cli/e2e/mcp.e2e.test.ts',
  'control/e2e/agent.e2e.test.ts',
  'control/e2e/app-builder.e2e.test.ts',
  'control/e2e/edge.e2e.test.ts',
  'control/e2e/egress.e2e.test.ts',
  'control/e2e/field.e2e.test.ts',
  'control/e2e/fleet-runtime.e2e.test.ts',
  'control/e2e/handles.e2e.test.ts',
  'control/e2e/interpreter-startup.e2e.test.ts',
  'control/e2e/interpreter.e2e.test.ts',
  'control/e2e/native-tools.e2e.test.ts',
  'control/e2e/processes.e2e.test.ts',
  'control/e2e/provider.e2e.test.ts',
  'control/e2e/public-api.e2e.test.ts',
  'control/e2e/repo-template.e2e.test.ts',
  'control/e2e/site.e2e.test.ts',
  'control/e2e/stack-backends.e2e.test.ts',
  'control/e2e/stack-postgres-fork.e2e.test.ts',
  'control/e2e/stack-web.e2e.test.ts',
] as const

export const CODING_AGENT_E2E = [
  'cli/e2e/coding-agents-1.e2e.test.ts',
  'cli/e2e/coding-agents-2.e2e.test.ts',
  'cli/e2e/coding-agents-3.e2e.test.ts',
  'cli/e2e/coding-agents-4.e2e.test.ts',
] as const

export const DEDICATED_E2E = [
  'control/e2e/fleet-two-node.e2e.test.ts',
  'control/e2e/gvisor-tools.e2e.test.ts',
  'control/e2e/hetzner.e2e.test.ts',
  'control/e2e/store-lease.e2e.test.ts',
  'control/e2e/wasm.e2e.test.ts',
] as const

/** Maps each extended stack E2E file to the template directories that trigger it. */
export const EXTENDED_STACK_OWNERS: Record<string, readonly string[]> = {
  'control/e2e/data-stacks.e2e.test.ts': ['templates/stacks/data/'],
  'control/e2e/python-stacks.e2e.test.ts': ['templates/stacks/python/'],
  'control/e2e/server-stacks.e2e.test.ts': [
    'templates/stacks/server/',
    'templates/stacks/services/',
  ],
  'control/e2e/stack-angular.e2e.test.ts': ['templates/stacks/angular/'],
  'control/e2e/stack-assistants.e2e.test.ts': ['templates/stacks/assistant/'],
  'control/e2e/stack-astro.e2e.test.ts': ['templates/stacks/astro/'],
  'control/e2e/stack-browsers.e2e.test.ts': [
    'templates/stacks/browser-project/',
  ],
  'control/e2e/stack-desktop.e2e.test.ts': [
    'templates/stacks/desktop-project/',
  ],
  'control/e2e/stack-expo-web.e2e.test.ts': ['templates/stacks/expo-web/'],
  'control/e2e/stack-jupyter.e2e.test.ts': ['templates/stacks/jupyter/'],
  'control/e2e/stack-knowledge.e2e.test.ts': ['templates/stacks/knowledge/'],
  'control/e2e/stack-language-services.e2e.test.ts': [
    'templates/stacks/native/',
    'templates/stacks/js-runtime/',
  ],
  'control/e2e/stack-laravel.e2e.test.ts': ['templates/stacks/laravel/'],
  'control/e2e/stack-local-model.e2e.test.ts': ['templates/stacks/llama-cpp/'],
  'control/e2e/stack-mongodb.e2e.test.ts': ['templates/stacks/mongodb/'],
  'control/e2e/stack-mysql.e2e.test.ts': ['templates/stacks/mysql/'],
  'control/e2e/stack-nestjs.e2e.test.ts': ['templates/stacks/nestjs/'],
  'control/e2e/stack-nuxt.e2e.test.ts': ['templates/stacks/nuxt/'],
  'control/e2e/stack-pgvector.e2e.test.ts': ['templates/stacks/pgvector/'],
  'control/e2e/stack-phoenix.e2e.test.ts': ['templates/stacks/phoenix/'],
  'control/e2e/stack-rails.e2e.test.ts': ['templates/stacks/rails/'],
  'control/e2e/stack-react-router.e2e.test.ts': [
    'templates/stacks/react-router/',
  ],
  'control/e2e/stack-rust.e2e.test.ts': ['templates/stacks/rust/'],
  'control/e2e/stack-solidstart.e2e.test.ts': ['templates/stacks/solidstart/'],
  'control/e2e/stack-spring-boot.e2e.test.ts': [
    'templates/stacks/spring-boot/',
  ],
  'control/e2e/stack-template.e2e.test.ts': [
    'templates/stacks/nextjs/',
    'templates/stacks/vite/',
    'templates/stacks/vite-react/',
    'templates/stacks/vue/',
    'templates/stacks/sveltekit/',
  ],
  'control/e2e/stack-vector.e2e.test.ts': ['templates/stacks/vector/'],
}

export const EXTENDED_STACK_E2E = Object.keys(EXTENDED_STACK_OWNERS).sort()

const SHARED_STACK_PREFIXES = [
  'templates/stacks/archive-inputs.ts',
  'templates/stacks/loopback-preview.ts',
  'templates/stacks/node-project.ts',
  'templates/stacks/projects.ts',
  'templates/stacks/watched-build.sh',
]

const CORE_STACK_DIRS = [
  'templates/stacks/backend/',
  'templates/stacks/express/',
  'templates/stacks/fastify/',
  'templates/stacks/hono/',
]

const CODING_AGENT_TRIGGERS = [
  'templates/coding-agents/',
  'sdk/typescript/src/coding-agents',
  'sdk/typescript/generate-coding-agents.ts',
  'cli/e2e/coding-agents',
]

const TEMPLATE_IMAGE_TESTS = new Set([
  'control/e2e/interpreter-startup.e2e.test.ts',
  'control/e2e/interpreter.e2e.test.ts',
  'control/e2e/native-tools.e2e.test.ts',
  'control/e2e/provider.e2e.test.ts',
  'control/e2e/stack-assistants.e2e.test.ts',
  'control/e2e/stack-browsers.e2e.test.ts',
  'control/e2e/stack-desktop.e2e.test.ts',
  'control/e2e/stack-jupyter.e2e.test.ts',
  'control/e2e/stack-knowledge.e2e.test.ts',
  'control/e2e/stack-local-model.e2e.test.ts',
  'control/e2e/stack-vector.e2e.test.ts',
])

const PYTHON_TESTS = new Set([
  'control/e2e/agent.e2e.test.ts',
  'control/e2e/field.e2e.test.ts',
  'control/e2e/interpreter.e2e.test.ts',
  'control/e2e/native-tools.e2e.test.ts',
  'control/e2e/site.e2e.test.ts',
])

const BROWSER_NPM_TESTS = new Set([
  'control/e2e/native-tools.e2e.test.ts',
  'control/e2e/stack-browsers.e2e.test.ts',
])

/** Select E2E test files for either full (nightly/release) or core (+ touched) mode. */
export function selectE2eFiles(
  mode: 'core' | 'full',
  changedFiles: readonly string[] = [],
  options: { includeStacks?: boolean; includeCodingAgents?: boolean } = {},
): string[] {
  if (mode === 'full') {
    return [...CORE_E2E, ...EXTENDED_STACK_E2E, ...CODING_AGENT_E2E].sort()
  }
  const selected = new Set<string>(CORE_E2E)
  if (options.includeStacks) {
    for (const file of EXTENDED_STACK_E2E) selected.add(file)
  }
  if (options.includeCodingAgents) {
    for (const file of CODING_AGENT_E2E) selected.add(file)
  }
  for (const changed of changedFiles) {
    if (!changed) continue
    if (
      SHARED_STACK_PREFIXES.some((prefix) => changed === prefix) ||
      (changed.startsWith('templates/stacks/') &&
        !CORE_STACK_DIRS.some((dir) => changed.startsWith(dir)) &&
        !Object.values(EXTENDED_STACK_OWNERS)
          .flat()
          .some((dir) => changed.startsWith(dir)))
    ) {
      for (const file of EXTENDED_STACK_E2E) selected.add(file)
    }
    for (const [suite, prefixes] of Object.entries(EXTENDED_STACK_OWNERS)) {
      if (
        changed === suite ||
        prefixes.some((prefix) => changed.startsWith(prefix))
      ) {
        selected.add(suite)
      }
    }
    if (CODING_AGENT_TRIGGERS.some((prefix) => changed.startsWith(prefix))) {
      for (const file of CODING_AGENT_E2E) selected.add(file)
    }
  }
  return [...selected].sort()
}

/** Balance test files across `total` shards by longest-processing-time first. */
export function shardFiles(
  files: readonly string[],
  timings: Record<string, number>,
  shard: number,
  total: number,
): string[] {
  if (shard < 1 || shard > total || total < 1) {
    throw new Error(`Invalid shard ${shard}/${total}`)
  }
  const defaultMs = 60_000
  const ranked = [...files].sort((a, b) => {
    const diff = (timings[b] ?? defaultMs) - (timings[a] ?? defaultMs)
    return diff !== 0 ? diff : a.localeCompare(b)
  })
  const buckets: { load: number; files: string[] }[] = Array.from(
    { length: total },
    () => ({ load: 0, files: [] }),
  )
  for (const file of ranked) {
    let best = 0
    for (let i = 1; i < buckets.length; i += 1) {
      if ((buckets[i]?.load ?? 0) < (buckets[best]?.load ?? 0)) best = i
    }
    const target = buckets[best]
    if (target) {
      target.files.push(file)
      target.load += timings[file] ?? defaultMs
    }
  }
  return (buckets[shard - 1]?.files ?? []).sort()
}

export function shardRequirements(files: readonly string[]) {
  return {
    hasFiles: files.length > 0,
    needsRust: files.includes('control/e2e/site.e2e.test.ts'),
    needsOpenOrange: files.includes('control/e2e/provider.e2e.test.ts'),
    needsTemplateImages: files.some((file) => TEMPLATE_IMAGE_TESTS.has(file)),
    needsPython: files.some((file) => PYTHON_TESTS.has(file)),
    needsBrowserNpm: files.some((file) => BROWSER_NPM_TESTS.has(file)),
  }
}

function main() {
  const args = process.argv.slice(2)
  let mode: 'core' | 'full' = 'core'
  let shardSpec = '1/1'
  let timingsPath = '.github/e2e-timings.json'
  let changedPath = ''
  let githubOutput = ''
  let includeStacks = false
  let includeCodingAgents = false

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--mode') mode = (args[++i] as 'core' | 'full') ?? 'core'
    else if (arg === '--shard') shardSpec = args[++i] ?? '1/1'
    else if (arg === '--timings') timingsPath = args[++i] ?? timingsPath
    else if (arg === '--changed-files') changedPath = args[++i] ?? ''
    else if (arg === '--github-output') githubOutput = args[++i] ?? ''
    else if (arg === '--include-stacks') includeStacks = args[++i] === 'true'
    else if (arg === '--include-coding-agents')
      includeCodingAgents = args[++i] === 'true'
  }

  const [shardStr, totalStr] = shardSpec.split('/')
  const shard = Number(shardStr)
  const total = Number(totalStr)
  const changedFiles =
    changedPath && existsSync(changedPath)
      ? readFileSync(changedPath, 'utf8')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
      : []
  const timingsDoc = existsSync(timingsPath)
    ? (JSON.parse(readFileSync(timingsPath, 'utf8')) as {
        files?: Record<string, number>
      })
    : {}
  const selected = selectE2eFiles(mode, changedFiles, {
    includeStacks,
    includeCodingAgents,
  })
  const mine = shardFiles(selected, timingsDoc.files ?? {}, shard, total)
  const reqs = shardRequirements(mine)

  if (githubOutput) {
    appendFileSync(
      githubOutput,
      [
        `files=${mine.join(' ')}`,
        `count=${mine.length}`,
        `has_files=${reqs.hasFiles}`,
        `needs_rust=${reqs.needsRust}`,
        `needs_open_orange=${reqs.needsOpenOrange}`,
        `needs_template_images=${reqs.needsTemplateImages}`,
        `needs_python=${reqs.needsPython}`,
        `needs_browser_npm=${reqs.needsBrowserNpm}`,
        '',
      ].join('\n'),
    )
  } else {
    for (const file of mine) console.log(file)
  }
}

if (import.meta.main) main()
