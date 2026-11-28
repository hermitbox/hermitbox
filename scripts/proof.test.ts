// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Exercise the merge proof against synthetic API answers: a fake `gh` answers each path from the
 * commits and runs a case gives it. It does not test the workflow's triggers or permissions, which
 * actionlint and the ruleset cover.
 */
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Step = { id?: string; run?: string }
const workflow = Bun.YAML.parse(await Bun.file(new URL('../.github/workflows/proof.yml', import.meta.url)).text())
const step: Step = workflow.jobs.proof.steps.find((s: Step) => s.id === 'proof')
const repository = { full_name: 'fixture/project', default_branch: 'main' }
const head = 'a'.repeat(40)
const older = 'b'.repeat(40)
const same = 'c'.repeat(40)
const trees: Record<string, string> = { [head]: '1'.repeat(40), [older]: '2'.repeat(40), [same]: '1'.repeat(40) }
const files = ['ci', 'any-host', 'engines', 'any-host-vm']
let id = 0
const run = (file: string, over: Record<string, unknown> = {}) => {
  const sha = (over.head_sha as string | undefined) ?? head
  return {
    id: ++id,
    path: `.github/workflows/${file}.yml`,
    event: 'workflow_dispatch',
    head_sha: sha,
    head_commit: { id: sha, tree_id: trees[sha] },
    status: 'completed',
    conclusion: 'success',
    repository,
    head_repository: repository,
    ...over,
  }
}
const green = (over: Record<string, unknown> = {}) => files.map((file) => run(file, over))

// Answers by path as the API would: a commit's tree, a run listing (newest first, by page or by
// head_sha), and an empty body for a status. An unknown commit fails, as a 404 does.
const fake = `#!/bin/sh
printf '%s\\n' "$@" >> "$CALLS"
path= head= page=1
for arg in "$@"; do
  case $arg in
    repos/*) path=$arg ;;
    head_sha=*) head=\${arg#head_sha=} ;;
    page=*) page=\${arg#page=} ;;
  esac
done
case $path in
  */git/commits/*) jq -ce --arg sha "\${path##*/}" '.[$sha] | select(.) | {sha: $sha, tree: {sha: .}}' "$TREES" ;;
  */actions/runs)
    if [ -n "$head" ]; then jq -c --arg sha "$head" '{workflow_runs: [.[] | select(.head_sha == $sha)]}' "$RUNS"
    else jq -c --argjson page "$page" '{workflow_runs: (sort_by(-.id) | .[($page - 1) * 100:$page * 100])}' "$RUNS"; fi ;;
  */statuses/*) echo '{}' ;;
  *) exit 1 ;;
esac
`

type Event = Record<string, unknown>
const finished = (sha: string): Event => ({ workflow_run: { head_sha: sha } })
const dispatched = (sha: string, ref = 'refs/heads/main'): Event => ({ inputs: { sha }, ref, repository })

function attempt(runs: unknown[], event: Event = finished(head)) {
  const dir = mkdtempSync(join(tmpdir(), 'hermitbox-proof-'))
  try {
    const output = join(dir, 'output')
    const calls = join(dir, 'calls')
    const payload = join(dir, 'event.json')
    writeFileSync(output, '')
    writeFileSync(calls, '')
    writeFileSync(payload, JSON.stringify(event))
    writeFileSync(join(dir, 'runs.json'), JSON.stringify(runs))
    writeFileSync(join(dir, 'trees.json'), JSON.stringify(trees))
    writeFileSync(join(dir, 'gh'), fake, { mode: 0o700 })
    const result = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', step.run ?? ''], {
      cwd: dir,
      env: {
        PATH: `${dir}:/usr/bin:/bin:/opt/homebrew/bin`,
        CALLS: calls,
        RUNS: join(dir, 'runs.json'),
        TREES: join(dir, 'trees.json'),
        GITHUB_EVENT_PATH: payload,
        GITHUB_REPOSITORY: repository.full_name,
        GITHUB_OUTPUT: output,
      },
    })
    const args = readFileSync(calls, 'utf8').trim().split('\n')
    return {
      code: result.exitCode,
      stderr: result.stderr.toString() + result.stdout.toString(),
      args,
      state: readFileSync(output, 'utf8').trim(),
      description: args.find((a) => a.startsWith('description='))?.slice('description='.length),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function proof(runs: unknown[], event: Event = finished(head), sha = head) {
  const result = attempt(runs, event)
  expect(result.code, result.stderr).toBe(0)
  expect(result.args).toContain(`repos/${repository.full_name}/statuses/${sha}`)
  expect(result.args).toContain('context=proof')
  return result
}

test('a head is proven only when all four dispatched workflows passed on it', () => {
  const result = proof(green())
  expect(result.state).toBe('state=success')
  expect(result.description).toBe('All four workflows passed on this commit')
})

test('a missing, running or foreign workflow leaves the head unproven', () => {
  const cases = [
    green().slice(1),
    [...green().slice(1), run('ci', { status: 'in_progress', conclusion: null })],
    [...green().slice(1), run('ci', { head_sha: older })],
    [...green().slice(1), run('ci', { event: 'push' })],
    [...green().slice(1), run('ci', { head_repository: { full_name: 'another/project' } })],
  ]
  for (const runs of cases) expect(proof(runs).state, JSON.stringify(runs.at(-1))).toBe('state=pending')
})

test('a failed workflow fails the proof, and its newest dispatch decides', () => {
  expect(proof([...green().slice(1), run('ci', { conclusion: 'failure' })]).state).toBe('state=failure')
  expect(proof([...green(), run('ci', { conclusion: 'cancelled' })]).state).toBe('state=failure')
  expect(proof([run('ci', { conclusion: 'failure' }), ...green()]).state).toBe('state=success')
})

test('the runs on another commit with the same tree prove a dispatched sha', () => {
  const result = proof(green({ head_sha: same }), dispatched(head))
  expect(result.state).toBe('state=success')
  expect(result.description).toBe('Proven by the runs on ccccccc, same tree')
  const mixed = proof([...green().slice(1), run('ci', { head_sha: same })], dispatched(head))
  expect(mixed.description).toBe('Proven by the runs on aaaaaaa, ccccccc, same tree')
})

test('a run without its head commit has that commit read for its tree', () => {
  const result = proof(green({ head_sha: same, head_commit: null }), dispatched(head))
  expect(result.state).toBe('state=success')
  expect(result.args).toContain(`repos/${repository.full_name}/git/commits/${same}`)
})

test('the runs on a commit with a different tree prove nothing', () => {
  const result = proof(green({ head_sha: older }), dispatched(head))
  expect(result.state).toBe('state=pending')
  expect(result.description).toBe('Waiting for all four workflows, dispatched on this commit or its tree')
})

test('a newer failure on a same-tree commit outweighs an older pass', () => {
  const result = proof([...green(), run('ci', { head_sha: same, conclusion: 'failure' })], dispatched(head))
  expect(result.state).toBe('state=failure')
  expect(proof([...green(), run('ci', { head_sha: same, conclusion: 'failure' }), run('ci')]).state).toBe(
    'state=success',
  )
})

test("the look back is bounded, and the commit's own runs are always found", () => {
  const filler = (count: number) => Array.from({ length: count }, () => run('ci', { head_sha: older }))
  expect(proof([...green(), ...filler(300)]).state).toBe('state=success')
  expect(proof([...green({ head_sha: same }), ...filler(150)], dispatched(head)).state).toBe('state=success')
  expect(proof([...green({ head_sha: same }), ...filler(300)], dispatched(head)).state).toBe('state=pending')
})

test('a dispatch with a sha that is not a full lowercase commit sha is refused', () => {
  for (const sha of ['abc123', 'A'.repeat(40), `${head}0`, `${head.slice(1)}\n`, `${head.slice(1)}g`, '']) {
    const result = attempt(green(), dispatched(sha))
    expect(result.code, JSON.stringify(sha)).not.toBe(0)
    expect(result.args, JSON.stringify(sha)).toEqual([''])
  }
})

test('a dispatch from a branch other than the default is refused', () => {
  const result = attempt(green(), dispatched(head, 'refs/heads/k5-branch'))
  expect(result.code).not.toBe(0)
  expect(result.args).toEqual([''])
})

test('a sha this repository has no commit for is refused', () => {
  const result = attempt(green(), dispatched('d'.repeat(40)))
  expect(result.code).not.toBe(0)
  expect(result.args.some((a) => a.includes('/statuses/'))).toBe(false)
})
