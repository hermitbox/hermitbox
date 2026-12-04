#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Git-ancestry-ordered concurrency control for push-to-main workflow runs.

Replaces racy job-level `push-main` concurrency groups where an older commit's
`changes` job finishing after a newer commit's `changes` job could cancel the
newer commit's run. Not for pull requests, worker branches, Nightly, or
manual dispatches, which keep their workflow-level concurrency groups.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time


SHA40 = re.compile(r'^[0-9a-f]{40}$')
ACTIVE_STATUSES = {'queued', 'in_progress', 'waiting', 'pending', 'requested'}
VERSION_RE = re.compile(r'^version\s*=\s*"([^"]+)"', re.MULTILINE)
REPOSITORY = Path(__file__).resolve().parent.parent
CHANGES_JOB_NAMES = {'Find what changed', 'Check release commit'}
NON_DOWNSTREAM_JOB_NAMES = CHANGES_JOB_NAMES | {'Commit subjects'}


def _git_show(ref_spec: str, repo_dir: Path = REPOSITORY) -> str | None:
    res = subprocess.run(
        ['git', '-C', str(repo_dir), 'show', ref_spec],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    if res.returncode != 0:
        return None
    return res.stdout


def version_raised_at(sha: str, repo_dir: Path = REPOSITORY) -> bool:
    """Return True when sha raises Cargo.toml's version or cannot be verified safely."""
    if not SHA40.fullmatch(sha):
        return True
    cur_toml = _git_show(f'{sha}:Cargo.toml', repo_dir)
    prev_toml = _git_show(f'{sha}^1:Cargo.toml', repo_dir)
    if cur_toml is None or prev_toml is None:
        return True
    cur_match = VERSION_RE.search(cur_toml)
    prev_match = VERSION_RE.search(prev_toml)
    if cur_match is None or prev_match is None:
        return True
    return cur_match.group(1) != prev_match.group(1)


def is_strict_ancestor(ancestor: str, descendant: str, repo_dir: Path = REPOSITORY) -> bool:
    """Return True iff ancestor and descendant are distinct 40-hex commits and ancestor < descendant."""
    if not SHA40.fullmatch(ancestor) or not SHA40.fullmatch(descendant) or ancestor == descendant:
        return False
    res = subprocess.run(
        ['git', '-C', str(repo_dir), 'merge-base', '--is-ancestor', ancestor, descendant],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return res.returncode == 0


def jobs_executing_downstream(jobs: list[dict]) -> bool:
    """Return True once changes succeeded or any non-gate downstream job has started."""
    for job in jobs:
        name = job.get('name') or ''
        status = job.get('status') or ''
        conclusion = job.get('conclusion') or ''
        if name in CHANGES_JOB_NAMES and status == 'completed' and conclusion == 'success':
            return True
        if name not in NON_DOWNSTREAM_JOB_NAMES and status in ('in_progress', 'completed'):
            return True
    return False


def _same_workflow_main_push(run: dict, repository: str, workflow_path: str, current_run_id: int) -> bool:
    if (run.get('repository') or {}).get('full_name') != repository:
        return False
    if (run.get('head_repository') or {}).get('full_name') != repository:
        return False
    if run.get('event') != 'push' or run.get('head_branch') != 'main':
        return False
    if run.get('path') != workflow_path:
        return False
    raw_id = run.get('id')
    if raw_id is None or int(raw_id) == current_run_id:
        return False
    head_sha = run.get('head_sha') or ''
    return bool(SHA40.fullmatch(head_sha))


def decide_actions(
    runs: list[dict],
    repository: str,
    workflow_path: str,
    current_run_id: int,
    current_sha: str,
    main_head: str | None,
    version_raised: bool,
    ancestor_check,
    release_check,
    downstream_started_check,
    check_main_head: bool = True,
) -> tuple[bool, list[int], list[int]]:
    """Decide whether current run is superseded, which pending runs to cancel, and which active runs to wait on.

    Returns `(self_superseded, run_ids_to_cancel, run_ids_to_wait)`.
    Release commits bypass queueing completely. Non-release runs self-cancel when
    `main_head` (unless `check_main_head=False`) or another push-main run is a strict
    descendant of `current_sha`. Strictly older non-release attempt-1 runs that are
    still queued/in `changes` are cancelled (keeping only the newest push waiting),
    while runs already executing downstream jobs are waited on instead of cancelled.
    """
    if version_raised:
        return (False, [], [])

    matching = [
        run for run in runs if _same_workflow_main_push(run, repository, workflow_path, current_run_id)
    ]

    if (
        check_main_head
        and SHA40.fullmatch(main_head or '')
        and main_head != current_sha
        and ancestor_check(current_sha, main_head)
    ):
        return (True, [], [])
    for run in matching:
        other_sha = run.get('head_sha') or ''
        if other_sha != current_sha and ancestor_check(current_sha, other_sha):
            return (True, [], [])

    to_cancel: list[int] = []
    to_wait: list[int] = []
    for run in matching:
        if run.get('status') not in ACTIVE_STATUSES:
            continue
        head_sha = run.get('head_sha') or ''
        if head_sha == current_sha:
            continue
        if int(run.get('run_attempt') or 1) != 1:
            continue
        if not ancestor_check(head_sha, current_sha) or release_check(head_sha):
            continue
        run_id = int(run['id'])
        if downstream_started_check(run_id):
            to_wait.append(run_id)
        else:
            to_cancel.append(run_id)
    return (False, sorted(to_cancel), sorted(to_wait))


def fetch_main_head(repository: str, repo_dir: Path = REPOSITORY) -> str | None:
    subprocess.run(
        [
            'git',
            '-C',
            str(repo_dir),
            'fetch',
            '--no-tags',
            '--quiet',
            'origin',
            '+refs/heads/main:refs/remotes/origin/main',
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    for ref in ('refs/remotes/origin/main', 'FETCH_HEAD'):
        rev = subprocess.run(
            ['git', '-C', str(repo_dir), 'rev-parse', '--verify', '--quiet', ref],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
        )
        local_head = rev.stdout.strip()
        if rev.returncode == 0 and SHA40.fullmatch(local_head):
            return local_head

    ls = subprocess.run(
        ['git', '-C', str(repo_dir), 'ls-remote', '--heads', 'origin', 'refs/heads/main'],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    if ls.returncode == 0:
        for line in ls.stdout.splitlines():
            parts = line.split()
            if parts and SHA40.fullmatch(parts[0]):
                return parts[0]

    api = subprocess.run(
        ['gh', 'api', '--method', 'GET', f'repos/{repository}/git/ref/heads/main', '--jq', '.object.sha'],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    candidate = api.stdout.strip()
    if api.returncode == 0 and SHA40.fullmatch(candidate):
        return candidate
    return None


def fetch_push_runs(repository: str, workflow_file: str) -> list[dict]:
    res = subprocess.run(
        [
            'gh',
            'api',
            '--method',
            'GET',
            f'repos/{repository}/actions/workflows/{workflow_file}/runs',
            '-f',
            'branch=main',
            '-f',
            'event=push',
            '-f',
            'per_page=30',
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if res.returncode != 0:
        print(f'Warning: failed to list workflow runs for {workflow_file}: {res.stderr.strip()}', file=sys.stderr)
        return []
    try:
        payload = json.loads(res.stdout)
    except json.JSONDecodeError:
        return []
    return payload.get('workflow_runs') or []


def is_run_executing_downstream(repository: str, run_id: int) -> bool:
    res = subprocess.run(
        [
            'gh',
            'api',
            '--method',
            'GET',
            f'repos/{repository}/actions/runs/{run_id}/jobs',
            '-f',
            'per_page=100',
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if res.returncode != 0:
        print(f'Warning: failed to list jobs for run {run_id}: {res.stderr.strip()}', file=sys.stderr)
        return True
    try:
        payload = json.loads(res.stdout)
    except json.JSONDecodeError:
        print(f'Warning: invalid jobs payload for run {run_id}', file=sys.stderr)
        return True
    return jobs_executing_downstream(payload.get('jobs') or [])


def run_is_finished(repository: str, run_id: int) -> bool:
    res = subprocess.run(
        ['gh', 'api', '--method', 'GET', f'repos/{repository}/actions/runs/{run_id}', '--jq', '.status'],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    return res.returncode == 0 and res.stdout.strip() == 'completed'


def cancel_run(repository: str, run_id: int) -> bool:
    res = subprocess.run(
        ['gh', 'api', '--method', 'POST', f'repos/{repository}/actions/runs/{run_id}/cancel'],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if res.returncode == 0:
        return True
    print(f'Note: cancel POST for run {run_id} returned {res.returncode}: {res.stderr.strip()}', file=sys.stderr)
    return False


def _write_output(path: Path | None, superseded: bool) -> None:
    if path is None:
        return
    with path.open('a', encoding='utf-8') as handle:
        handle.write(f'superseded={"true" if superseded else "false"}\n')


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--workflow', required=True, help='Workflow filename under .github/workflows/')
    parser.add_argument('--run-id', type=int, required=True)
    parser.add_argument('--sha', required=True)
    parser.add_argument('--version-raised', default=None)
    parser.add_argument('--repository', default=os.environ.get('GITHUB_REPOSITORY', ''))
    parser.add_argument('--github-output', type=Path, default=None)
    parser.add_argument('--poll-interval', type=int, default=20)
    parser.add_argument('--wait-timeout', type=int, default=3300)
    parser.add_argument(
        '--no-check-main-head',
        action='store_true',
        help='Only treat same-workflow push-main descendants as superseding (for path-filtered workflows).',
    )
    args = parser.parse_args()

    if not args.repository:
        _write_output(args.github_output, False)
        return 0

    if args.version_raised in (None, ''):
        version_raised = version_raised_at(args.sha)
    else:
        version_raised = args.version_raised.lower() == 'true'

    if version_raised:
        print(f'Run {args.run_id} ({args.sha[:12]}) raises Cargo.toml version; bypassing main push queue.', flush=True)
        _write_output(args.github_output, False)
        return 0

    workflow_path = f'.github/workflows/{args.workflow}'
    deadline = time.monotonic() + args.wait_timeout

    while True:
        runs = fetch_push_runs(args.repository, args.workflow)
        main_head = fetch_main_head(args.repository)
        superseded, to_cancel, to_wait = decide_actions(
            runs=runs,
            repository=args.repository,
            workflow_path=workflow_path,
            current_run_id=args.run_id,
            current_sha=args.sha,
            main_head=main_head,
            version_raised=False,
            ancestor_check=is_strict_ancestor,
            release_check=version_raised_at,
            downstream_started_check=lambda rid: is_run_executing_downstream(args.repository, rid),
            check_main_head=not args.no_check_main_head,
        )

        if superseded:
            _write_output(args.github_output, True)
            print(
                f'Run {args.run_id} ({args.sha[:12]}) is superseded by newer main work; cancelling self.',
                flush=True,
            )
            cancelled = False
            for attempt in range(3):
                if cancel_run(args.repository, args.run_id) or run_is_finished(args.repository, args.run_id):
                    cancelled = True
                    break
                time.sleep(2 ** attempt)
            if not cancelled:
                return 1
            cancel_deadline = time.monotonic() + 60.0
            while time.monotonic() < cancel_deadline:
                if run_is_finished(args.repository, args.run_id):
                    return 0
                time.sleep(2.0)
            return 0 if run_is_finished(args.repository, args.run_id) else 1

        for old_id in to_cancel:
            print(f'Cancelling older pending main run {old_id} in {args.workflow}.', flush=True)
            cancel_run(args.repository, old_id)

        if not to_wait:
            _write_output(args.github_output, False)
            return 0

        if time.monotonic() >= deadline:
            print(f'Timed out waiting on active main runs {to_wait} in {args.workflow}; proceeding.', flush=True)
            _write_output(args.github_output, False)
            return 0

        print(f'Waiting for active older main run(s) {to_wait} in {args.workflow} to finish...', flush=True)
        time.sleep(args.poll_interval)


if __name__ == '__main__':
    raise SystemExit(main())
