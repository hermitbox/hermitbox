// SPDX-License-Identifier: Apache-2.0
/** What a project's sandbox shows of itself: its state and guarantees, its live logs and
 * metrics, its database, what it can and can't reach, and its files exported as a git
 * repository. Read through the public SDK; nothing here changes the project's history
 * (project.ts). */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Hermitbox, Sandbox } from 'hermitbox'
import type { Project } from './project.ts'
import probes from './sandbox/probes.mjs' with { type: 'text' }

/** The dev server's port in the `vite-react` template, which neighbours would also serve. */
const PREVIEW_PORT = 5173
const PSQL = '/data/.hermitbox/services/postgres/bin/psql'
/** What the export leaves out: installed packages, Hermitbox's own and the builder's files. */
const NOT_EXPORTED = [
  './node_modules',
  './dist',
  './.hermitbox',
  './.hermitbox-coding-agent',
  './.app-builder',
]

export async function status(hb: Hermitbox, project: Project) {
  const box = await hb.sandbox(project.sandbox, { wake: false })
  return {
    state: box.state,
    isolation: box.isolation,
    guarantees: box.guarantees ?? {},
    previewUrl: project.previewUrl,
    required: project.required,
    refused: project.refused,
  }
}

/** Each try at reaching something from inside the sandbox, as probes.mjs reports it. */
export async function reachability(box: Sandbox) {
  await box.files.mkdir('.app-builder')
  await box.write('.app-builder/probes.mjs', probes)
  const result = await box.run([
    'node',
    '.app-builder/probes.mjs',
    String(PREVIEW_PORT),
  ])
  return result.stdout
    .split('\n')
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          kind: string
          label: string
          outcome: 'reached' | 'blocked'
          detail: string
        },
    )
}

async function sql(box: Sandbox, script: string, variables: string[] = []) {
  const result = await box.run(
    [
      'sh',
      '-c',
      `exec ${PSQL} "$DATABASE_URL" -XAtq -v ON_ERROR_STOP=1 "$@" -f -`,
      'sh',
      ...variables.flatMap((variable) => ['-v', variable]),
    ],
    { stdin: script },
  )
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'psql failed')
  return result.stdout.trim()
}

/** The tables in the app's database and their first rows. */
export async function database(box: Sandbox) {
  const tables = (
    await sql(
      box,
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1;",
    )
  )
    .split('\n')
    .filter(Boolean)
  return Promise.all(
    tables.map(async (table) => ({
      table,
      rows: JSON.parse(
        await sql(
          box,
          'SELECT coalesce(json_agg(t), \'[]\') FROM (SELECT * FROM :"table" LIMIT 20) t;',
          [`table=${table}`],
        ),
      ) as Record<string, unknown>[],
    })),
  )
}

/** Git on this machine, over files that came from a sandbox: no hooks or monitor of theirs run. */
function git(cwd: string, ...args: string[]) {
  const done = spawnSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    { cwd, encoding: 'utf8' },
  )
  if (done.error)
    throw new Error(`git is needed to export: ${done.error.message}`)
  if (done.status !== 0)
    throw new Error(done.stderr.trim() || `git ${args[0]} failed`)
  return done.stdout.trim()
}

/** Why `remote` can't take an export, or nothing when it can. Only a network remote, `https://`,
 * `ssh://` or `user@host:path`: a path on this machine would run that repository's hooks here, and
 * the project's own files, which the agent wrote, could be that repository. */
export function remoteRefusal(remote: string) {
  if (remote.startsWith('-')) return 'A remote is a URL, not an option'
  if (/^[\w.-]+@[\w.-]+:[^/-]/.test(remote)) return undefined
  let url: URL
  try {
    url = new URL(remote)
  } catch {
    return 'Give the remote as an https:// or ssh:// URL, or user@host:path'
  }
  if (!['https:', 'ssh:'].includes(url.protocol) || !url.hostname)
    return 'Only an https:// or ssh:// remote takes an export'
  return undefined
}

/** The project's files as a git repository on this machine: one commit with every request in its
 * message, pushed to `remote` when one is given (with this machine's own git credentials), and
 * written as a bundle either way. */
export async function exportGit(
  box: Sandbox,
  project: Project,
  remote?: string,
) {
  const refused = remote === undefined ? undefined : remoteRefusal(remote)
  if (refused) throw new Error(refused)
  await box.files.mkdir('.app-builder')
  const tar = await box.run([
    'tar',
    // Any repository the agent made stays behind: its config and hooks are the sandbox's.
    '--exclude=.git',
    ...NOT_EXPORTED.map((path) => `--exclude=${path}`),
    '-cf',
    '.app-builder/export.tar',
    '.',
  ])
  if (tar.code !== 0) throw new Error(tar.stderr.trim() || 'tar failed')
  const directory = mkdtempSync(join(tmpdir(), 'app-builder-export-'))
  const repository = join(directory, 'repository')
  writeFileSync(
    join(directory, 'export.tar'),
    await box.readBytes('.app-builder/export.tar'),
  )
  await box.files.delete('.app-builder/export.tar')
  mkdirSync(repository)
  // A link from the sandbox could point anywhere on this machine; the export takes none.
  const listed = spawnSync('tar', ['-tvf', join(directory, 'export.tar')], {
    encoding: 'utf8',
  })
  if (listed.status !== 0) throw new Error('Could not read the export')
  if (listed.stdout.split('\n').some((line) => /^[lh]/.test(line)))
    throw new Error('The project has links in it; the export takes files only')
  const unpacked = spawnSync('tar', [
    '-xf',
    join(directory, 'export.tar'),
    '--no-same-owner',
    '--no-same-permissions',
    '-C',
    repository,
  ])
  if (unpacked.status !== 0) throw new Error('Could not unpack the export')
  git(repository, 'init', '-q', '-b', 'main')
  git(repository, 'add', '-A')
  const message = [
    project.name,
    '',
    ...project.versions.map((version) => `v${version.n}: ${version.prompt}`),
  ].join('\n')
  git(
    repository,
    '-c',
    'user.name=The app builder',
    '-c',
    'user.email=app-builder@localhost',
    'commit',
    '-q',
    '--no-verify',
    '--no-gpg-sign',
    '-m',
    message,
  )
  if (remote) {
    // Checked above; git refuses any other transport too, a local path's above all.
    git(
      repository,
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.https.allow=always',
      '-c',
      'protocol.ssh.allow=always',
      'push',
      '-q',
      remote,
      'main',
    )
  }
  const bundle = join(directory, 'project.bundle')
  git(repository, 'bundle', 'create', '-q', bundle, 'HEAD', 'main')
  return {
    bundle,
    commit: git(repository, 'rev-parse', 'HEAD'),
    pushed: Boolean(remote),
  }
}

/** The sandbox's live logs and metrics, until `signal` ends them. */
export function live(
  box: Sandbox,
  signal: AbortSignal,
  send: (event: { type: 'log' | 'metrics'; data: unknown }) => void,
) {
  const logs = (async () => {
    for await (const record of box.logs({ follow: true, tail: 50 }, signal))
      send({ type: 'log', data: record })
  })()
  const metrics = (async () => {
    for await (const sample of box.top({ follow: true, signal }))
      send({ type: 'metrics', data: sample })
  })()
  return Promise.allSettled([logs, metrics])
}
