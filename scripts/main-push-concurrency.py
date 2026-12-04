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
QUEUED_STATUSES = {'queued', 'waiting', 'pending', 'requested'}
ACTIVE_STATUSES = QUEUED_STATUSES | {'in_progress'}
VERSION_RE = re.compile(r'^version\s*=\s*"([^"]+)"', re.MULTILINE)
REPOSITORY = Path(__file__).resolve().parent.parent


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


def jobs_have_started(jobs: list[dict]) -> bool:
    """Return True if any job in the run has started or already completed."""
    return any((job.get('status') or '') in ('in_progress', 'completed') for job in jobs)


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
    check_main_head: bool = True,
) -> tuple[bool, list[int], list[int]]:
    """Decide whether current run is superseded, which queued runs to cancel, and which in-progress runs to wait on.

    Returns `(self_superseded, run_ids_to_cancel, run_ids_to_wait)`.
    Release commits bypass queueing completely. Non-release runs self-cancel when
    `main_head` (unless `check_main_head=False`) or another push-main run is a strict
    descendant of `current_sha`. Strictly older non-release attempt-1 runs that are
    still queued are candidates for cancellation (re-verified for zero started jobs before
    cancelling), while all in-progress older non-release runs wait so gate runs self-cancel
    cooperatively and downstream runs finish uninterrupted.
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
        status = run.get('status') or ''
        if status not in ACTIVE_STATUSES:
            continue
        head_sha = run.get('head_sha') or ''
        if head_sha == current_sha:
            continue
        if int(run.get('run_attempt') or 1) != 1:
            continue
        if not ancestor_check(head_sha, current_sha) or release_check(head_sha):
            continue
        run_id = int(run['id'])
        if status in QUEUED_STATUSES:
            to_cancel.append(run_id)
        else:
            to_wait.append(run_id)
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
    runs_by_id: dict[int, dict] = {}
    for status in sorted(ACTIVE_STATUSES):
        res = subprocess.run(
            [
                'gh',
                'api',
                '--paginate',
                '--slurp',
                '--method',
                'GET',
                f'repos/{repository}/actions/workflows/{workflow_file}/runs',
                '-f',
                'branch=main',
                '-f',
                'event=push',
                '-f',
                f'status={status}',
                '-f',
                'per_page=100',
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        if res.returncode != 0:
            print(
                f'Warning: failed to list {status} workflow runs for {workflow_file}: {res.stderr.strip()}',
                file=sys.stderr,
            )
            continue
        try:
            pages = json.loads(res.stdout)
        except json.JSONDecodeError:
            continue
        for page in pages:
            for run in page.get('workflow_runs') or []:
                rid = run.get('id')
                if rid is not None:
                    runs_by_id[int(rid)] = run

    recent = subprocess.run(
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
            'per_page=100',
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if recent.returncode != 0:
        print(
            f'Warning: failed to list recent workflow runs for {workflow_file}: {recent.stderr.strip()}',
            file=sys.stderr,
        )
    else:
        try:
            payload = json.loads(recent.stdout)
        except json.JSONDecodeError:
            payload = {}
        for run in payload.get('workflow_runs') or []:
            rid = run.get('id')
            if rid is not None:
                runs_by_id[int(rid)] = run
    return list(runs_by_id.values())


def merge_observed_blockers(
    current_wait_ids: list[int],
    observed_blockers: set[int],
    finished_check,
) -> list[int]:
    """Retain previously observed blockers across polls until completion is verified."""
    observed_blockers.update(current_wait_ids)
    current_set = set(current_wait_ids)
    for rid in list(observed_blockers):
        if rid not in current_set and finished_check(rid):
            observed_blockers.discard(rid)
    return sorted(observed_blockers)


def run_cancellation_state(repository: str, run_id: int) -> str:
    """Return 'queued' only while run is queued/pending attempt-1 with zero started jobs."""
    run_res = subprocess.run(
        ['gh', 'api', '--method', 'GET', f'repos/{repository}/actions/runs/{run_id}'],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if run_res.returncode != 0:
        print(f'Warning: failed to inspect run {run_id}: {run_res.stderr.strip()}', file=sys.stderr)
        return 'in_progress'
    try:
        run_payload = json.loads(run_res.stdout)
    except json.JSONDecodeError:
        print(f'Warning: invalid run payload for run {run_id}', file=sys.stderr)
        return 'in_progress'

    status = run_payload.get('status') or ''
    if status == 'completed':
        return 'completed'
    if status not in QUEUED_STATUSES or int(run_payload.get('run_attempt') or 1) != 1:
        return 'in_progress'

    jobs_res = subprocess.run(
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
    if jobs_res.returncode != 0:
        print(f'Warning: failed to list jobs for run {run_id}: {jobs_res.stderr.strip()}', file=sys.stderr)
        return 'in_progress'
    try:
        jobs_payload = json.loads(jobs_res.stdout)
    except json.JSONDecodeError:
        print(f'Warning: invalid jobs payload for run {run_id}', file=sys.stderr)
        return 'in_progress'
    jobs = jobs_payload.get('jobs') or []
    if int(jobs_payload.get('total_count') or 0) > len(jobs) or jobs_have_started(jobs):
        return 'in_progress'
    return 'queued'


def cancel_queued_runs(
    run_ids: list[int],
    *,
    inspect_state,
    cancel_fn,
    finished_fn,
    workflow: str,
) -> list[int]:
    """Cancel only still-queued runs; return any IDs that started and must be waited on instead."""
    started_to_wait: list[int] = []
    for old_id in run_ids:
        state = inspect_state(old_id)
        if state == 'queued':
            print(f'Cancelling older pending main run {old_id} in {workflow}.', flush=True)
            if not cancel_fn(old_id) and not finished_fn(old_id):
                started_to_wait.append(old_id)
        elif state == 'in_progress':
            print(
                f'Older main run {old_id} in {workflow} started before cancellation; waiting instead.',
                flush=True,
            )
            started_to_wait.append(old_id)
    return started_to_wait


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
    observed_blockers: set[int] = set()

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

        extra_wait = cancel_queued_runs(
            to_cancel,
            inspect_state=lambda rid: run_cancellation_state(args.repository, rid),
            cancel_fn=lambda rid: cancel_run(args.repository, rid),
            finished_fn=lambda rid: run_is_finished(args.repository, rid),
            workflow=args.workflow,
        )
        wait_ids = merge_observed_blockers(
            sorted(set(to_wait) | set(extra_wait)),
            observed_blockers,
            lambda rid: run_is_finished(args.repository, rid),
        )

        if not wait_ids:
            _write_output(args.github_output, False)
            return 0

        if time.monotonic() >= deadline:
            print(f'Timed out waiting on active main runs {wait_ids} in {args.workflow}; proceeding.', flush=True)
            _write_output(args.github_output, False)
            return 0

        print(f'Waiting for active older main run(s) {wait_ids} in {args.workflow} to finish...', flush=True)
        time.sleep(args.poll_interval)


if __name__ == '__main__':
    raise SystemExit(main())
