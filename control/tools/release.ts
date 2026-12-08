// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Build the CLI/control/edge binaries and deterministic runtime assets for the same Cargo release. */
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expectedPythonVersion } from '../src/release-version.ts'
import { lockfileDrift } from './release-lockfiles.ts'

const root = new URL('../../', import.meta.url).pathname
const version = /^version = "([^"]+)"/m.exec(
  readFileSync(join(root, 'Cargo.toml'), 'utf8'),
)?.[1]
if (!version) throw new Error('Cargo version missing')
const sdkVersion = JSON.parse(
  readFileSync(join(root, 'sdk/typescript/package.json'), 'utf8'),
).version
const pythonVersion = /^version = "([^"]+)"/m.exec(
  readFileSync(join(root, 'sdk/python/pyproject.toml'), 'utf8'),
)?.[1]
const rustSdkVersion = /^version = "([^"]+)"/m.exec(
  readFileSync(join(root, 'sdk/rust/Cargo.toml'), 'utf8'),
)?.[1]
if (
  sdkVersion !== version ||
  pythonVersion !== expectedPythonVersion(version) ||
  rustSdkVersion !== version
)
  throw new Error('SDK versions must match Cargo.toml')
const target = join(root, 'control/src/generated/release.ts')
// REUSE-IgnoreStart
const contents = `// SPDX-License-Identifier: AGPL-3.0-only\n// Generated from Cargo.toml by control/tools/release.ts.\nexport const HERMITBOX_VERSION = '${version}'\n`
// REUSE-IgnoreEnd
const mode = process.argv[2] ?? 'check'
if (mode !== 'build' && mode !== 'build-cli') {
  const actionGuide = join(root, 'docs/integrations/github-actions.md')
  const actionContents = readFileSync(actionGuide, 'utf8')
  const actionPin = /(^- uses: hermitbox\/hermitbox\/action@v)[^\r\n]+/m
  if (!actionPin.test(actionContents))
    throw new Error('Action connect guide is missing its release pin')
  const versionedAction = actionContents.replace(
    actionPin,
    (_match, prefix: string) => `${prefix}${version}`,
  )
  if (mode === 'generate') writeFileSync(actionGuide, versionedAction)
  else if (actionContents !== versionedAction)
    throw new Error(
      'Action connect guide release drift; run release.ts generate',
    )
}
if (mode === 'check') {
  if (readFileSync(target, 'utf8') !== contents)
    throw new Error('Release version drift')
  const drift = lockfileDrift(root)
  if (drift.length > 0)
    throw new Error(`Cargo.lock release version drift:\n${drift.join('\n')}`)
  process.exit(0)
}
mkdirSync(join(root, 'control/src/generated'), { recursive: true })
writeFileSync(target, contents)
if (mode === 'generate') process.exit(0)
if (mode !== 'build' && mode !== 'build-cli')
  throw new Error('release.ts check|generate|build|build-cli')
mkdirSync(join(root, 'dist'), { recursive: true })
for (const [source, name] of [
  ['cli/src/main.ts', 'hermitbox'],
  ['control/src/main.ts', 'hermitbox-control'],
  ['edge/src/agent.ts', 'hermitbox-edge'],
]) {
  if (mode === 'build-cli' && name !== 'hermitbox') continue
  const preview =
    name === 'hermitbox' && process.env.HERMITBOX_PREVIEW_PUBLIC_KEY
      ? [
          `--define=HERMITBOX_PREVIEW_PUBLIC_KEY=${JSON.stringify(process.env.HERMITBOX_PREVIEW_PUBLIC_KEY)}`,
        ]
      : []
  const result = Bun.spawnSync(
    [
      'bun',
      'build',
      '--compile',
      ...preview,
      source as string,
      '--outfile',
      `dist/${name}`,
    ],
    {
      cwd: root,
      stdout: 'inherit',
      stderr: 'inherit',
    },
  )
  if (result.exitCode !== 0) throw new Error(`${name} compilation failed`)
}
// A local build can serve the server preset. Host archives and the other CLI arrive in release packaging.
const cliAsset =
  process.arch === 'arm64' ? 'hermitbox-linux-arm64' : 'hermitbox'
if (cliAsset !== 'hermitbox')
  cpSync(join(root, 'dist/hermitbox'), join(root, 'dist', cliAsset))
const installer = Bun.spawnSync(
  ['sh', 'deploy/render-installer.sh', 'dist', version, cliAsset],
  {
    cwd: root,
    stdout: 'inherit',
    stderr: 'inherit',
  },
)
if (installer.exitCode !== 0) throw new Error('Installer generation failed')
if (mode === 'build-cli') process.exit(0)
// The package's own build script, which CI's live callers run too.
const sdk = Bun.spawnSync(['bun', 'run', '--cwd', 'sdk/typescript', 'build'], {
  cwd: root,
  stdout: 'inherit',
  stderr: 'inherit',
})
if (sdk.exitCode !== 0) throw new Error('SDK JavaScript build failed')
const assets = join(root, 'target/release-assets/control')
mkdirSync(assets, { recursive: true })
cpSync(
  join(root, 'control/src/schema/migrations'),
  join(assets, 'migrations'),
  { recursive: true },
)
for (const file of ['join.sh', 'daemon.json'])
  cpSync(join(root, 'control/src', file), join(assets, file))
const result = Bun.spawnSync(
  [
    'tar',
    '--sort=name',
    '--mtime=@0',
    '--owner=0',
    '--group=0',
    '--numeric-owner',
    '-czf',
    join(root, 'dist/hermitbox-control-assets.tar.gz'),
    '-C',
    join(root, 'target/release-assets'),
    'control',
  ],
  { stdout: 'inherit', stderr: 'inherit' },
)
if (result.exitCode !== 0) throw new Error('Runtime asset archive failed')
