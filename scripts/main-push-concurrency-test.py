#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 The Hermitbox Authors
# SPDX-License-Identifier: AGPL-3.0-only
"""Unit tests for scripts/main-push-concurrency.py.

Covers out-of-order batch pushes, path-filtered workflow behavior (`codeql.yml`),
release-commit protection (L-070), foreign/non-main isolation, and real Git
ancestry + Cargo version checks. Not an integration test against GitHub's live REST API.
"""
import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest


SPEC = importlib.util.spec_from_file_location(
    'main_push_concurrency',
    Path(__file__).with_name('main-push-concurrency.py'),
)
assert SPEC is not None and SPEC.loader is not None
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


REPO = 'hermitbox/hermitbox'
WF = '.github/workflows/ci.yml'


def sha(tag: str) -> str:
    return (tag * 40)[:40]


def make_run(
    run_id: int,
    head_sha: str,
    *,
    status: str = 'in_progress',
    event: str = 'push',
    branch: str = 'main',
    path: str = WF,
    repo: str = REPO,
    head_repo: str = REPO,
    run_attempt: int = 1,
) -> dict:
    return {
        'id': run_id,
        'head_sha': head_sha,
        'status': status,
        'event': event,
        'head_branch': branch,
        'path': path,
        'run_attempt': run_attempt,
        'repository': {'full_name': repo},
        'head_repository': {'full_name': head_repo},
    }


class MainPushConcurrencyTests(unittest.TestCase):
    def test_batch_four_commits_drops_late_ancestors_and_waits_for_active_while_cancelling_pending(self) -> None:
        c1, c2, c3, c4 = sha('1'), sha('2'), sha('3'), sha('4')
        order = [c1, c2, c3, c4]
        ancestor = lambda a, b: a in order and b in order and order.index(a) < order.index(b)
        runs = [
            make_run(101, c1, status='in_progress'),
            make_run(102, c2, status='queued'),
            make_run(103, c3, status='in_progress'),
            make_run(104, c4, status='in_progress'),
        ]
        # Older c3 finishing late sees main_head=c4 -> self-cancels and never touches c4 or others.
        superseded, cancel_from_c3, wait_from_c3 = MOD.decide_actions(
            runs, REPO, WF, 103, c3, c4, False, ancestor, lambda _: False, lambda rid: rid == 101
        )
        self.assertTrue(superseded)
        self.assertEqual(cancel_from_c3, [])
        self.assertEqual(wait_from_c3, [])

        # Newest c4 waits for active downstream run 101 instead of cancelling it, while cancelling pending 102 and 103.
        superseded_4, cancel_from_c4, wait_from_c4 = MOD.decide_actions(
            runs, REPO, WF, 104, c4, c4, False, ancestor, lambda _: False, lambda rid: rid == 101
        )
        self.assertFalse(superseded_4)
        self.assertEqual(cancel_from_c4, [102, 103])
        self.assertEqual(wait_from_c4, [101])

    def test_stale_main_head_reading_older_commit_never_cancels_newer_commit(self) -> None:
        older, newer = sha('a'), sha('b')
        order = [older, newer]
        ancestor = lambda a, b: a in order and b in order and order.index(a) < order.index(b)
        runs = [
            make_run(500, older, status='queued'),
            make_run(501, newer, status='in_progress'),
        ]
        # Even if main_head temporarily read stale `older`, `newer` is NOT an ancestor of `older`.
        superseded, to_cancel, to_wait = MOD.decide_actions(
            runs, REPO, WF, 501, newer, older, False, ancestor, lambda _: False, lambda _: False
        )
        self.assertFalse(superseded)
        self.assertEqual(to_cancel, [500])
        self.assertEqual(to_wait, [])

    def test_higher_run_id_on_older_commit_is_still_cancelled_never_vice_versa(self) -> None:
        older, newer = sha('a'), sha('b')
        order = [older, newer]
        ancestor = lambda a, b: a in order and b in order and order.index(a) < order.index(b)
        runs = [
            make_run(999, older, status='queued'),
            make_run(500, newer, status='in_progress'),
        ]
        superseded, to_cancel, to_wait = MOD.decide_actions(
            runs, REPO, WF, 500, newer, None, False, ancestor, lambda _: False, lambda _: False
        )
        self.assertFalse(superseded)
        self.assertEqual(to_cancel, [999])
        self.assertEqual(to_wait, [])

        # Even if main_head lookup failed (None), older run 999 sees descendant 500 in same workflow and self-cancels.
        superseded_old, cancel_old, wait_old = MOD.decide_actions(
            runs, REPO, WF, 999, older, None, False, ancestor, lambda _: False, lambda _: False
        )
        self.assertTrue(superseded_old)
        self.assertEqual(cancel_old, [])
        self.assertEqual(wait_old, [])

    def test_excludes_reruns_from_cancellation_and_waiting_targets(self) -> None:
        older, newer = sha('a'), sha('b')
        order = [older, newer]
        ancestor = lambda a, b: a in order and b in order and order.index(a) < order.index(b)
        runs = [
            make_run(200, older, status='in_progress', run_attempt=2),
            make_run(201, newer, status='in_progress', run_attempt=1),
        ]
        superseded, to_cancel, to_wait = MOD.decide_actions(
            runs, REPO, WF, 201, newer, newer, False, ancestor, lambda _: False, lambda _: False
        )
        self.assertFalse(superseded)
        self.assertEqual(to_cancel, [])
        self.assertEqual(to_wait, [])

    def test_no_check_main_head_protects_path_filtered_codeql_runs(self) -> None:
        rust_change, docs_head, newer_rust = sha('1'), sha('2'), sha('3')
        order = [rust_change, docs_head, newer_rust]
        ancestor = lambda a, b: a in order and b in order and order.index(a) < order.index(b)
        cql = '.github/workflows/codeql.yml'
        runs_without_newer_cql = [make_run(10, rust_change, path=cql)]

        # A docs commit (`docs_head`) moved main head without triggering CodeQL -> do NOT supersede.
        superseded_1, cancel_1, wait_1 = MOD.decide_actions(
            runs_without_newer_cql,
            REPO,
            cql,
            10,
            rust_change,
            docs_head,
            False,
            ancestor,
            lambda _: False,
            lambda _: False,
            check_main_head=False,
        )
        self.assertFalse(superseded_1)
        self.assertEqual(cancel_1, [])
        self.assertEqual(wait_1, [])

        # Once a newer commit (`newer_rust`) actually triggers CodeQL, `rust_change` IS superseded.
        runs_with_newer_cql = runs_without_newer_cql + [make_run(20, newer_rust, path=cql)]
        superseded_2, cancel_2, wait_2 = MOD.decide_actions(
            runs_with_newer_cql,
            REPO,
            cql,
            10,
            rust_change,
            newer_rust,
            False,
            ancestor,
            lambda _: False,
            lambda _: False,
            check_main_head=False,
        )
        self.assertTrue(superseded_2)
        self.assertEqual(cancel_2, [])
        self.assertEqual(wait_2, [])

        superseded_3, cancel_3, wait_3 = MOD.decide_actions(
            runs_with_newer_cql,
            REPO,
            cql,
            20,
            newer_rust,
            newer_rust,
            False,
            ancestor,
            lambda _: False,
            lambda _: False,
            check_main_head=False,
        )
        self.assertFalse(superseded_3)
        self.assertEqual(cancel_3, [10])
        self.assertEqual(wait_3, [])

    def test_release_commits_bypass_queue_and_are_never_cancelled_or_self_superseded(self) -> None:
        older, rel, after = sha('1'), sha('2'), sha('3')
        order = [older, rel, after]
        ancestor = lambda a, b: a in order and b in order and order.index(a) < order.index(b)
        is_rel = lambda s: s == rel
        runs = [
            make_run(10, older),
            make_run(20, rel),
            make_run(30, after),
        ]
        # Commit after release skips release commit 20 when cancelling/waiting older ancestors.
        superseded_after, cancel_after, wait_after = MOD.decide_actions(
            runs, REPO, WF, 30, after, after, False, ancestor, is_rel, lambda _: True
        )
        self.assertFalse(superseded_after)
        self.assertEqual(cancel_after, [])
        self.assertEqual(wait_after, [10])

        # Release commit itself bypasses queue completely (neither waits nor self-cancels).
        superseded_rel, cancel_rel, wait_rel = MOD.decide_actions(
            runs, REPO, WF, 20, rel, after, True, ancestor, is_rel, lambda _: True
        )
        self.assertFalse(superseded_rel)
        self.assertEqual(cancel_rel, [])
        self.assertEqual(wait_rel, [])

    def test_ignores_same_sha_completed_non_main_and_other_workflows(self) -> None:
        old, cur = sha('1'), sha('2')
        order = [old, cur]
        ancestor = lambda a, b: a in order and b in order and order.index(a) < order.index(b)
        runs = [
            make_run(1, cur, status='in_progress'),
            make_run(2, old, status='completed'),
            make_run(3, old, event='workflow_dispatch'),
            make_run(4, old, branch='topic'),
            make_run(5, old, path='.github/workflows/any-host.yml'),
            make_run(6, old, head_repo='fork/hermitbox'),
            make_run(7, old, status='waiting'),
        ]
        superseded, to_cancel, to_wait = MOD.decide_actions(
            runs, REPO, WF, 99, cur, cur, False, ancestor, lambda _: False, lambda _: False
        )
        self.assertFalse(superseded)
        self.assertEqual(to_cancel, [7])
        self.assertEqual(to_wait, [])

    def test_jobs_executing_downstream_distinguishes_waiting_gate_from_active_work(self) -> None:
        self.assertFalse(MOD.jobs_executing_downstream([]))
        self.assertFalse(
            MOD.jobs_executing_downstream([
                {'name': 'Commit subjects', 'status': 'completed', 'conclusion': 'success'},
                {'name': 'Find what changed', 'status': 'in_progress', 'conclusion': None},
                {'name': 'Format, lint, tests and structure', 'status': 'queued', 'conclusion': None},
            ])
        )
        self.assertTrue(
            MOD.jobs_executing_downstream([
                {'name': 'Find what changed', 'status': 'completed', 'conclusion': 'success'},
            ])
        )
        self.assertTrue(
            MOD.jobs_executing_downstream([
                {'name': 'Check release commit', 'status': 'completed', 'conclusion': 'success'},
            ])
        )
        self.assertTrue(
            MOD.jobs_executing_downstream([
                {'name': 'Format, lint, tests and structure', 'status': 'in_progress', 'conclusion': None},
            ])
        )

    def test_real_git_ancestry_and_cargo_version_check(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            git = lambda *args: subprocess.check_output(
                ['git', '-C', str(repo), *args], text=True
            ).strip()
            subprocess.check_call(['git', 'init', '-b', 'main', str(repo)], stdout=subprocess.DEVNULL)
            git('config', 'user.email', 'test@example.com')
            git('config', 'user.name', 'Test')
            cargo = repo / 'Cargo.toml'
            cargo.write_text('[workspace.package]\nversion = "0.2.10"\n', encoding='utf-8')
            git('add', 'Cargo.toml')
            git('commit', '-m', 'init')
            c1 = git('rev-parse', 'HEAD')

            (repo / 'notes.txt').write_text('one\n', encoding='utf-8')
            git('add', 'notes.txt')
            git('commit', '-m', 'non-release')
            c2 = git('rev-parse', 'HEAD')

            # Dependency bump modifying Cargo.toml without changing version must NOT count as release.
            cargo.write_text('[workspace.package]\nversion = "0.2.10"\n[workspace.dependencies]\nfoo = "1.0"\n', encoding='utf-8')
            git('add', 'Cargo.toml')
            git('commit', '-m', 'dep bump')
            c2_dep = git('rev-parse', 'HEAD')

            cargo.write_text('[workspace.package]\nversion = "0.2.11"\n[workspace.dependencies]\nfoo = "1.0"\n', encoding='utf-8')
            git('add', 'Cargo.toml')
            git('commit', '-m', 'release bump')
            c3 = git('rev-parse', 'HEAD')

            self.assertTrue(MOD.is_strict_ancestor(c1, c2, repo))
            self.assertTrue(MOD.is_strict_ancestor(c2, c2_dep, repo))
            self.assertTrue(MOD.is_strict_ancestor(c2_dep, c3, repo))
            self.assertFalse(MOD.is_strict_ancestor(c3, c2, repo))
            self.assertFalse(MOD.is_strict_ancestor(c2, c2, repo))
            self.assertFalse(MOD.version_raised_at(c2, repo))
            self.assertFalse(MOD.version_raised_at(c2_dep, repo))
            self.assertTrue(MOD.version_raised_at(c3, repo))
            self.assertTrue(MOD.version_raised_at(c1, repo))
            self.assertTrue(MOD.version_raised_at(sha('f'), repo))

    def test_fetch_main_head_updates_origin_main_without_fetch_refspec(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            remote = root / 'remote.git'
            upstream = root / 'upstream'
            clone = root / 'clone'
            subprocess.check_call(['git', 'init', '--bare', '-b', 'main', str(remote)], stdout=subprocess.DEVNULL)
            subprocess.check_call(['git', 'init', '-b', 'main', str(upstream)], stdout=subprocess.DEVNULL)
            for args in (
                ['config', 'user.email', 'test@example.com'],
                ['config', 'user.name', 'Test'],
            ):
                subprocess.check_call(['git', '-C', str(upstream), *args])
            (upstream / 'Cargo.toml').write_text('[workspace.package]\nversion = "0.2.10"\n', encoding='utf-8')
            subprocess.check_call(['git', '-C', str(upstream), 'add', 'Cargo.toml'])
            subprocess.check_call(['git', '-C', str(upstream), 'commit', '-m', 'init'], stdout=subprocess.DEVNULL)
            subprocess.check_call(['git', '-C', str(upstream), 'remote', 'add', 'origin', str(remote)])
            subprocess.check_call(['git', '-C', str(upstream), 'push', 'origin', 'main'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

            subprocess.check_call(['git', 'clone', '--quiet', str(remote), str(clone)])
            subprocess.check_call(['git', '-C', str(clone), 'config', '--unset-all', 'remote.origin.fetch'])

            (upstream / 'extra.txt').write_text('two\n', encoding='utf-8')
            subprocess.check_call(['git', '-C', str(upstream), 'add', 'extra.txt'])
            subprocess.check_call(['git', '-C', str(upstream), 'commit', '-m', 'next'], stdout=subprocess.DEVNULL)
            subprocess.check_call(['git', '-C', str(upstream), 'push', 'origin', 'main'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            first_sha = subprocess.check_output(['git', '-C', str(clone), 'rev-parse', 'HEAD'], text=True).strip()
            second_sha = subprocess.check_output(['git', '-C', str(upstream), 'rev-parse', 'HEAD'], text=True).strip()

            self.assertEqual(MOD.fetch_main_head(REPO, clone), second_sha)
            origin_main = subprocess.check_output(
                ['git', '-C', str(clone), 'rev-parse', '--verify', 'refs/remotes/origin/main'],
                text=True,
            ).strip()
            self.assertEqual(origin_main, second_sha)
            self.assertTrue(MOD.is_strict_ancestor(first_sha, second_sha, clone))


if __name__ == '__main__':
    unittest.main()
