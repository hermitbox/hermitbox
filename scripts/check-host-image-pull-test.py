# SPDX-License-Identifier: AGPL-3.0-only
"""Exercise the two Any host Docker acceptance steps with a local cache and registry stand-in."""

from itertools import takewhile
import os
from pathlib import Path
import re
import subprocess
import tempfile
from textwrap import dedent
import unittest


ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = (ROOT / '.github/workflows/any-host.yml').read_text()
MATRIX = 'One command, hello, repeat, upgrade and purge'
RELOCATION = 'Relocation in Alpine with the default profile'
IMAGES = dict(re.findall(r'^          - distro: (.+)\n            image: (\S+)$', WORKFLOW, re.M))


def step_command(name):
    step = WORKFLOW.split(f'      - name: {name}\n', 1)[1].split('      - ', 1)[0]
    body = step.split('        run: |\n', 1)[1]
    return dedent(''.join(takewhile(lambda line: not line.strip() or line.startswith('          '),
                                    body.splitlines(keepends=True))))


DOCKER = '''#!/bin/sh
set -eu
for arg do
    case "$arg" in *@sha256:*) image=$arg ;; esac
done
cached() { [ "$(cat cache)" = "$image" ]; }
pull() {
    echo "pull $image" >> events
    if [ -n "$TIMEOUTS" ] && [ "$(wc -l < events)" -le "$TIMEOUTS" ]; then
        echo 'registry: context deadline exceeded (Client.Timeout exceeded while awaiting headers)' >&2
        return 1
    fi
    if [ "$AVAILABLE" != "$image" ]; then echo 'registry: toomanyrequests' >&2; return 1; fi
    echo "$image" > cache
    echo "$image"
}
case "$1" in
    image) [ "$2" = inspect ] && cached ;;
    pull) pull ;;
    run)
        if [ "$EVICT_ON_RUN" = 1 ]; then
            echo "evict $image" >> events
            : > cache
        fi
        if ! cached; then
            case " $* " in *' --pull=never '*) exit 125 ;; esac
            pull || exit 125
        fi
        echo "run $image" >> events
        exit "$ACCEPTANCE_STATUS" ;;
    *) exit 2 ;;
esac
'''


class HostImagePull(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        for path in ('.github', 'scripts'):
            (self.work / path).symlink_to(ROOT / path)
        docker = self.work / 'docker'
        docker.write_text(DOCKER)
        docker.chmod(0o755)
        self.mirror = IMAGES['Alpine']
        self.assertRegex(self.mirror, r'^mirror\.gcr\.io/library/alpine:[^@]+@sha256:[0-9a-f]{64}$')
        self.origin = self.mirror.replace('mirror.gcr.io/', 'docker.io/', 1)
        # An image with one source: not behind mirror.gcr.io, so no Docker Hub fallback.
        self.single = IMAGES['Debian']
        self.assertNotRegex(self.single, r'^mirror\.gcr\.io/')

    def exercise(self, step=MATRIX, *, image=None, available='', cached='', acceptance_status=0, evict_on_run=False,
                 timeouts=0):
        (self.work / 'cache').write_text(cached)
        (self.work / 'events').write_text('')
        env = {'PATH': str(self.work) + os.pathsep + os.defpath, 'AVAILABLE': available,
               'ACCEPTANCE_STATUS': str(acceptance_status), 'EVICT_ON_RUN': '1' if evict_on_run else '0',
               'GITHUB_STEP_SUMMARY': os.devnull, 'TIMEOUTS': str(timeouts) if timeouts else '',
               'HERMITBOX_PULL_RETRY_DELAY': '0'}
        if step == MATRIX:
            env.update(TEST_IMAGE=image or self.mirror, TEST_MODE='default')
        result = subprocess.run(['bash', '-eo', 'pipefail', '-c', step_command(step)], cwd=self.work,
                                env=env, capture_output=True, text=True)
        events = (self.work / 'events').read_text().splitlines()
        return result, events

    def test_mirror_quota_uses_the_same_pin_from_docker_hub(self):
        for step in (MATRIX, RELOCATION):
            with self.subTest(step=step):
                result, events = self.exercise(step, available=self.origin)
                self.assertEqual(result.returncode, 0, f'{result.stderr}\n{events}')
                self.assertEqual(events, [f'pull {self.mirror}', f'pull {self.origin}', f'run {self.origin}'])

    def test_cached_pin_requires_no_pull(self):
        result, events = self.exercise(cached=self.mirror)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(events, [f'run {self.mirror}'])

    def test_evicted_pin_stops_before_an_implicit_pull_or_acceptance(self):
        for step in (MATRIX, RELOCATION):
            with self.subTest(step=step):
                result, events = self.exercise(step, cached=self.mirror, available=self.mirror, evict_on_run=True)
                self.assertEqual(result.returncode, 125, events)
                self.assertEqual(events, [f'evict {self.mirror}'])

    def test_failed_pulls_never_start_acceptance(self):
        result, events = self.exercise()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(events, [f'pull {self.mirror}', f'pull {self.origin}'])

    def test_acceptance_failure_is_returned_after_one_run(self):
        result, events = self.exercise(available=self.mirror, acceptance_status=23)
        self.assertEqual(result.returncode, 23, result.stderr)
        self.assertEqual(events, [f'pull {self.mirror}', f'run {self.mirror}'])

    def test_registry_timeout_is_asked_again(self):
        image = self.single
        result, events = self.exercise(image=image, timeouts=3)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(events, [f'pull {image}'] * 3)

    def test_registry_timeout_then_success_runs_acceptance(self):
        image = self.single
        result, events = self.exercise(image=image, available=image, timeouts=2)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(events, [f'pull {image}'] * 3 + [f'run {image}'])

    def test_other_registry_failure_uses_only_its_configured_source(self):
        image = self.single
        result, events = self.exercise(image=image)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(events, [f'pull {image}'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
