// SPDX-License-Identifier: Apache-2.0
/** Coding agents for any sandbox: recipes that identify public upstream packages at pinned
 * versions, the install plan each tier runs inside the sandbox, and a headless task for the
 * agents that take one. The CLI's `hermitbox create <agent>` opens these in a terminal; an app
 * installs one into its own sandbox with `installCodingAgent`. Not for creating sandboxes or
 * caching their snapshots, which stay with the caller.
 * Parts (`./`): `coding-agent-release.ts` installs verified release archives;
 * `coding-agent-runtime.ts` bootstraps the process tier's portable runtimes. */

import { createHash } from 'node:crypto'
import { installAgentRelease } from './coding-agent-release.ts'
import { portableRuntime } from './coding-agent-runtime.ts'
import { CODING_IMAGES as codingImages } from './generated/coding-agents.ts'
import type { Sandbox } from './handles.ts'
import { prepareTemplate, type TemplateOptions } from './template.ts'
import { HermitboxError } from './transport.ts'

export type Recipe = {
  source: 'npm' | 'pip' | 'binary' | 'goose' | 'crush' | 'cursor'
  spec: string
  bin: string
  digest?: string
  requires?: string[]
  args?: string[]
  /** The memory its terminal needs to reach its first prompt, where the default unit is too small. */
  memoryMb?: number
  /** The arguments that give it one task to finish without a terminal, before the task's text. */
  task?: string[]
  /** What its headless run needs in its environment, beside the caller's keys. */
  taskEnv?: Record<string, string>
}
export type AgentTier = 'vm' | 'gvisor' | 'container' | 'process'

const npm = (spec: string, bin: string): Recipe => ({
  source: 'npm',
  spec,
  bin,
})
const pip = (spec: string, bin: string): Recipe => ({
  source: 'pip',
  spec,
  bin,
})
export const agents = new Map<string, Recipe>([
  // A sandbox is where skipping permission prompts is meant to happen; IS_SANDBOX lets it as root.
  [
    'claude',
    {
      ...npm('@anthropic-ai/claude-code@2.1.332', 'claude'),
      task: [
        '--output-format',
        'stream-json',
        '--verbose',
        '--permission-mode',
        'bypassPermissions',
        '-p',
      ],
      taskEnv: { IS_SANDBOX: '1' },
    },
  ],
  // Hermitbox owns the terminal process. Codex's separate background server also requires procps.
  [
    'codex',
    {
      ...npm('@openai/codex@0.172.0', 'codex'),
      args: ['--no-daemon'],
      task: [
        'exec',
        '--json',
        '--skip-git-repo-check',
        '--dangerously-bypass-approvals-and-sandbox',
      ],
    },
  ],
  ['opencode', npm('opencode-ai@1.19.6', 'opencode')],
  ['gemini', npm('@google/gemini-cli@0.71.1', 'gemini')],
  ['aider', pip('aider-chat==0.86.2', 'aider')],
  ['goose', { source: 'goose', spec: 'v1.61.0', bin: 'goose' }],
  ['amp', npm('@sourcegraph/amp@0.0.1795595990-g1e82b4', 'amp')],
  ['pi', npm('@mariozechner/pi-coding-agent@0.73.1', 'pi')],
  ['qwen', npm('@qwen-code/qwen-code@0.28.4', 'qwen')],
  ['copilot', npm('@github/copilot@1.0.115', 'copilot')],
  ['vibe', pip('mistral-vibe==3.1.5', 'vibe')],
  ['cline', npm('cline@3.0.75', 'cline')],
  // Kilo uses about 700 MiB as it starts; under a 512 MiB limit it is killed before its prompt.
  ['kilo', { ...npm('@kilocode/cli@7.8.32', 'kilo'), memoryMb: 1024 }],
  ['auggie', npm('@augmentcode/auggie@1.2.3', 'auggie')],
  // Droid's npm install peaks near 540 MiB; under a 512 MiB limit it is killed before its prompt.
  ['droid', { ...npm('@factory/cli@1.20.0', 'droid'), memoryMb: 1024 }],
  ['continue', npm('@continuedev/cli@1.5.47', 'cn')],
  // The pinned OpenHands SDK imports Authlib at startup but omits it from its wheel metadata.
  [
    'openhands',
    { ...pip('openhands==1.16.0', 'openhands'), requires: ['Authlib==1.9.10'] },
  ],
  ['crush', { source: 'crush', spec: 'v0.102.0', bin: 'crush' }],
  [
    'cursor',
    { source: 'cursor', spec: '2026.11.22-e9042b2', bin: 'cursor-agent' },
  ],
])

export function agentRecipe(
  name: string,
  bin?: string,
  digest?: string,
): Recipe {
  const known = agents.get(name)
  if (known && !bin && !digest) return known
  if (!bin || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bin))
    throw new Error(
      'Choose a listed agent, or specify a pinned npm:, pip: or HTTPS release and --bin NAME',
    )
  if (
    name.startsWith('npm:') &&
    !digest &&
    /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(
      name.slice(4),
    )
  )
    return npm(name.slice(4), bin)
  if (
    name.startsWith('pip:') &&
    !digest &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*==\d+[a-zA-Z0-9.]*$/.test(name.slice(4))
  )
    return pip(name.slice(4), bin)
  if (name.startsWith('https:') && digest && /^[a-f0-9]{64}$/.test(digest)) {
    const url = new URL(name)
    if (!url.username && !url.password && !url.search && !url.hash)
      return { source: 'binary', spec: url.href, bin, digest }
  }
  throw new Error(
    'Use npm:package@version, pip:package==version, or a public HTTPS binary URL with --sha256 DIGEST',
  )
}

const directory = '.hermitbox-coding-agent'
export const agentLauncher = `./${directory}/start`
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
// These are the image digests used in templates/{node,python}-interpreter/Dockerfile.

// Read a single fixed regular member from the authenticated Goose archive; never unpack its tree.
const download = `import hashlib, os, platform, shutil, sys, tarfile, tempfile, urllib.request
kind, url, digest, destination = sys.argv[1:]
if kind == "goose":
    arch, digest = {"x86_64": ("x86_64", "442bc7ce579e12f01bc9725295445bfc4ac50ee49a01331a31884abd6e59f7b7"), "aarch64": ("aarch64", "ec0cbcb6676dcc4d138fa12ad4bafefdbb989d97734d62a7be91621ec879d3f9")}[platform.machine()]
    url = f"https://github.com/block/goose/releases/download/{url}/goose-{arch}-unknown-linux-gnu.tar.gz"
with tempfile.TemporaryFile() as source:
    with urllib.request.urlopen(url, timeout=60) as response:
        shutil.copyfileobj(response, source)
    source.seek(0)
    if hashlib.file_digest(source, "sha256").hexdigest() != digest:
        raise ValueError("Release digest mismatch")
    source.seek(0)
    with open(destination, "xb") as out:
        if kind == "goose":
            with tarfile.open(fileobj=source, mode="r:gz") as archive:
                matches = [entry for entry in archive if entry.name in ("goose", "./goose") and entry.isfile()]
                if len(matches) != 1: raise ValueError("Missing Goose executable")
                with archive.extractfile(matches[0]) as member: shutil.copyfileobj(member, out)
        else: shutil.copyfileobj(source, out)
    os.chmod(destination, 0o700)`

export function agentTemplate(
  recipe: Recipe,
  isolation: AgentTier,
  image = recipe.source === 'npm' ? codingImages.node : codingImages.python,
  /** Fetch the pinned runtime the agent needs, as the process tier always does, when the
   * sandbox doesn't have it. */
  portable = isolation === 'process',
): TemplateOptions {
  const { bin, source, spec } = recipe
  const root = `"$PWD/${directory}"`
  const executable = `${root}/bin/${bin}`
  const runtime = portable
    ? portableRuntime(source === 'npm' ? 'node' : 'python-standalone')
    : ''
  const prefix = `umask 077; mkdir -p ${root}/bin ${root}/home; export HOME=${root}/home${runtime ? `; ${runtime}` : ''}`
  const args = [...(recipe.args ?? []).map(quote), '"$@"'].join(' ')
  let install: string
  let launch = `exec ${executable} ${args}`
  if (source === 'npm') {
    install = `npm install -g --prefix ${root} --no-audit --no-fund -- ${quote(spec)}`
  } else if (source === 'pip') {
    const packages = [spec, ...(recipe.requires ?? [])].map(quote).join(' ')
    // pip unpacks the target installation in a temporary directory before moving it into place.
    install = `mkdir -p ${root}/tmp; TMPDIR=${root}/tmp python3 -m pip install --disable-pip-version-check --no-cache-dir --target ${root}/python ${packages}`
    launch = `export PYTHONPATH=${root}/python; exec python3 ${root}/python/bin/${bin} ${args}`
  } else if (source === 'crush' || source === 'cursor') {
    install = `python3 -c ${quote(installAgentRelease)} ${source} ${quote(spec)} ${executable}`
  } else {
    install = `python3 -c ${quote(download)} ${source} ${quote(spec)} ${quote(recipe.digest ?? '')} ${executable}`
  }
  const script = `#!/bin/sh\nset -eu\nexport HOME=${root}/home PATH=${root}/bin:${root}/runtime/bin:"$PATH"\n${launch}\n`
  const plan = {
    isolation,
    ...(isolation === 'process' ? {} : { from: image }),
    run: [
      `set -eu; ${prefix}; ${install}; printf %s ${quote(script)} > ${quote(agentLauncher)}; chmod 700 ${quote(agentLauncher)}`,
    ],
    ready: `test -x ${quote(agentLauncher)} && test -f ${source === 'pip' ? `${root}/python/bin/${bin}` : executable}`,
  }
  const hash = createHash('sha256')
    .update(JSON.stringify(plan))
    .digest('hex')
    .slice(0, 16)
  return { name: `coding-${bin}-${isolation}-${hash}`, ...plan }
}

const tiers: readonly AgentTier[] = ['vm', 'gvisor', 'container', 'process']

/** Install a coding agent into a running sandbox, on that sandbox's own tier, and return the
 * command that starts it in the sandbox's working directory. A listed agent takes its name; a
 * package or release takes `bin` (and `sha256` for a release), as `hermitbox create` does. */
export async function installCodingAgent(
  box: Sandbox,
  name: string,
  options: { bin?: string; sha256?: string } = {},
) {
  const isolation = box.isolation as AgentTier
  if (!tiers.includes(isolation))
    throw new HermitboxError(
      0,
      'unsupported',
      `Coding agents install on the ${tiers.join(', ')} tiers, not ${box.isolation}`,
    )
  const recipe = agentRecipe(name, options.bin, options.sha256)
  // A sandbox made from another image may lack the agent's runtime; the pinned one is fetched
  // with curl, as the process tier does, and without curl the install is refused by name.
  const needs = recipe.source === 'npm' ? 'npm' : 'python3'
  const found = await box.run([
    'sh',
    '-c',
    `command -v ${needs} >/dev/null && echo present || { command -v curl >/dev/null && echo portable || echo missing; }`,
  ])
  const runtime = found.stdout.trim()
  if (runtime === 'missing')
    throw new HermitboxError(
      0,
      'unsupported',
      `${recipe.bin} needs ${needs}, which this sandbox lacks, or curl to fetch a pinned runtime`,
    )
  await prepareTemplate(
    box,
    agentTemplate(
      recipe,
      isolation,
      undefined,
      isolation === 'process' || runtime === 'portable',
    ),
  )
  return { launcher: agentLauncher, bin: recipe.bin }
}

/** The command and environment that give a listed agent one task to finish without a terminal,
 * after `installCodingAgent`. Its output is the agent's own: Claude Code's and Codex's are JSON
 * lines. Keys go in the caller's environment for the run, never on disk. */
export function codingAgentTask(name: string, prompt: string) {
  const recipe = agents.get(name)
  if (!recipe?.task)
    throw new HermitboxError(
      0,
      'unsupported',
      `${name} has no headless task here; agents with one: ${[...agents]
        .filter(([, known]) => known.task)
        .map(([known]) => known)
        .join(', ')}`,
    )
  return {
    command: [agentLauncher, ...recipe.task, prompt],
    env: { ...recipe.taskEnv },
  }
}
