// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Rust build cache's source (.github/actions/rust-build-cache/source.sh): a job starts only
 * from a cache that a push to main of this repository left from the same workflow, whatever
 * newer artifact of that name a branch, a dispatch, a pull request or a fork made. A stand-in `gh`
 * answers from recorded API shapes through the real jq, as `gh api --jq` would.
 */
import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = join(import.meta.dir, '..', '.github', 'actions', 'rust-build-cache', 'source.sh')
const repo = 'hermitbox/hermitbox'
const repoId = 1
const name = 'rust-build-cache-ci-test'
const self = 9000

type Run = { event: string; path: string; head_branch: string; head: string }
type Artifact = { run: number; branch: string; created: string; fork?: boolean; expired?: boolean }

function run(id: number, { event, path, head_branch, head }: Run) {
  return {
    id,
    event,
    path,
    head_branch,
    head_repository: { full_name: head },
    repository: { full_name: repo },
  }
}

function artifact({ run, branch, created, fork, expired }: Artifact) {
  return {
    name,
    expired: expired ?? false,
    created_at: created,
    workflow_run: { id: run, head_branch: branch, head_repository_id: fork ? 2 : repoId, repository_id: repoId },
  }
}

function source(runs: Record<number, Run>, artifacts: Artifact[] | null) {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-rust-build-cache-'))
  try {
    const answers = join(dir, 'answers')
    mkdirSync(answers)
    for (const [id, shape] of Object.entries(runs)) {
      writeFileSync(join(answers, `runs-${id}.json`), JSON.stringify(run(Number(id), shape)))
    }
    if (artifacts) {
      writeFileSync(
        join(answers, 'artifacts.json'),
        JSON.stringify({ total_count: artifacts.length, artifacts: artifacts.map(artifact) }),
      )
    }
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    // gh api PATH --jq EXPR, answered from the recorded shape for PATH; a path without one fails as
    // an API error would.
    writeFileSync(
      join(bin, 'gh'),
      [
        '#!/bin/sh',
        `[ "$1" = api ] && [ "$3" = --jq ] || exit 2`,
        'case "$2" in',
        `  repos/${repo}/actions/runs/*) file="$ANSWERS/runs-\${2##*/}.json" ;;`,
        `  "repos/${repo}/actions/artifacts?name=${name}&per_page=100") file="$ANSWERS/artifacts.json" ;;`,
        '  *) exit 3 ;;',
        'esac',
        '[ -f "$file" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }',
        'exec jq -r "$4" "$file"',
        '',
      ].join('\n'),
    )
    chmodSync(join(bin, 'gh'), 0o755)
    const output = join(dir, 'output')
    const summary = join(dir, 'summary')
    writeFileSync(output, '')
    const result = Bun.spawnSync(['bash', script], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ANSWERS: answers,
        GITHUB_REPOSITORY: repo,
        GITHUB_RUN_ID: String(self),
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        HERMITBOX_CACHE_NAME: name,
      },
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return { output: readFileSync(output, 'utf8').trim(), summary: readFileSync(summary, 'utf8') }
  } finally {
    rmSync(dir, { recursive: true })
  }
}

const ci = '.github/workflows/ci.yml'
const consumer: Run = { event: 'workflow_dispatch', path: ci, head_branch: 'k120-topic', head: repo }

test('a job starts from the newest cache a main push of its own workflow left', () => {
  const { output, summary } = source(
    {
      [self]: consumer,
      1: { event: 'push', path: ci, head_branch: 'main', head: repo },
      2: { event: 'push', path: ci, head_branch: 'main', head: repo },
    },
    [
      { run: 1, branch: 'main', created: '2026-11-25T10:00:00Z' },
      { run: 2, branch: 'main', created: '2026-11-25T11:00:00Z' },
    ],
  )
  expect(output).toBe('run-id=2')
  expect(summary).toContain("from main's push run 2")
})

test('newer caches from anywhere but a main push of the same workflow are passed over', () => {
  const { output } = source(
    {
      [self]: consumer,
      1: { event: 'push', path: ci, head_branch: 'main', head: repo },
      // A branch's own run, a dispatch and a pull request on main, another workflow's push.
      3: { event: 'workflow_dispatch', path: ci, head_branch: 'k7-poison', head: repo },
      4: { event: 'workflow_dispatch', path: ci, head_branch: 'main', head: repo },
      5: { event: 'pull_request', path: ci, head_branch: 'main', head: repo },
      6: { event: 'push', path: '.github/workflows/engines.yml', head_branch: 'main', head: repo },
      // A fork's branch called main, as its own record and as the artifact list shows it.
      7: { event: 'push', path: ci, head_branch: 'main', head: 'someone/hermitbox' },
      8: { event: 'pull_request', path: ci, head_branch: 'main', head: 'someone/hermitbox' },
    },
    [
      { run: 1, branch: 'main', created: '2026-11-25T08:00:00Z' },
      { run: 3, branch: 'k7-poison', created: '2026-11-25T09:00:00Z' },
      { run: 4, branch: 'main', created: '2026-11-25T09:10:00Z' },
      { run: 5, branch: 'main', created: '2026-11-25T09:20:00Z' },
      { run: 6, branch: 'main', created: '2026-11-25T09:30:00Z' },
      { run: 7, branch: 'main', created: '2026-11-25T09:40:00Z' },
      { run: 8, branch: 'main', created: '2026-11-25T09:50:00Z', fork: true },
      { run: 2, branch: 'main', created: '2026-11-25T09:55:00Z', expired: true },
    ],
  )
  expect(output).toBe('run-id=1')
})

test('with no trusted cache, or no answer from the API, the job compiles cold and goes on', () => {
  const untrusted = source(
    { [self]: consumer, 3: { event: 'workflow_dispatch', path: ci, head_branch: 'k7-poison', head: repo } },
    [{ run: 3, branch: 'k7-poison', created: '2026-11-25T09:00:00Z' }],
  )
  expect(untrusted.output).toBe('')
  expect(untrusted.summary).toContain('compiling cold')

  const unlisted = source({ [self]: consumer }, null)
  expect(unlisted.output).toBe('')
  expect(unlisted.summary).toContain('could not be listed')

  const unknown = source({}, [{ run: 1, branch: 'main', created: '2026-11-25T08:00:00Z' }])
  expect(unknown.output).toBe('')
  expect(unknown.summary).toContain('workflow is unknown')

  // A candidate whose run can't be read is skipped, not trusted.
  const unreadable = source({ [self]: consumer }, [{ run: 1, branch: 'main', created: '2026-11-25T08:00:00Z' }])
  expect(unreadable.output).toBe('')
})
