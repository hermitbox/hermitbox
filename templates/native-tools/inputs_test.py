# SPDX-License-Identifier: AGPL-3.0-only
"""The native tool archives reach the build cache through the templates' one retry policy.

Only loopback HTTP and temporary directories are used.
"""
import contextlib
from http import HTTPStatus
import io
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from archive_retry_test import DIGEST, PAYLOAD, ArchiveFixture
import inputs


class FillTests(ArchiveFixture):
    def setUp(self):
        super().setUp()
        self.cache = self.root / 'cache'
        self.artifact = {'name': 'fixture', 'url': self.http + '/archive', 'sha256': DIGEST}
        response = patch.object(inputs.archive_retry.urllib.request, 'urlopen', self.opener.open)
        response.start()
        self.addCleanup(response.stop)

    def fill(self):
        with contextlib.redirect_stdout(io.StringIO()):
            inputs.fill(self.cache, [self.artifact])

    def test_the_input_mirror_comes_first(self):
        mirrored = self.input_mirror()
        self.server.script[mirrored] = [PAYLOAD]
        self.fill()
        self.assertEqual((self.cache / 'fixture.download').read_bytes(), PAYLOAD)
        self.assertEqual(self.paths(), [mirrored])

    def test_a_refusing_mirror_and_an_upstream_outage_are_waited_out(self):
        mirrored = self.input_mirror()
        self.server.script[mirrored] = [HTTPStatus.FORBIDDEN]
        self.server.script['/archive'] = [HTTPStatus.SERVICE_UNAVAILABLE, PAYLOAD]
        self.fill()
        self.assertEqual((self.cache / 'fixture.download').read_bytes(), PAYLOAD)
        self.assertEqual(self.paths(), [mirrored, '/archive', '/archive'])

    def test_a_verified_copy_is_kept_and_other_bytes_are_replaced(self):
        self.cache.mkdir()
        (self.cache / 'fixture.download').write_bytes(PAYLOAD)
        self.fill()
        self.assertEqual(self.paths(), [])
        (self.cache / 'fixture.download').write_bytes(b'stale')
        self.server.script['/archive'] = [PAYLOAD]
        self.fill()
        self.assertEqual((self.cache / 'fixture.download').read_bytes(), PAYLOAD)

    def test_bytes_other_than_the_pin_are_never_written(self):
        self.server.script['/archive'] = [b'other bytes']
        with self.assertRaises(SystemExit):
            self.fill()
        self.assertEqual(sorted(self.cache.iterdir()), [])

    def test_the_build_reads_the_cache_and_refuses_other_bytes_there(self):
        self.cache.mkdir()
        (self.cache / 'fixture.download').write_bytes(PAYLOAD)
        self.assertEqual(inputs.read(self.artifact, self.cache), PAYLOAD)
        (self.cache / 'fixture.download').write_bytes(b'stale')
        with self.assertRaises(SystemExit):
            inputs.read(self.artifact, self.cache)
        self.assertEqual(self.paths(), [])

    def test_every_pin_is_a_digest_the_input_mirror_can_serve(self):
        self.assertEqual([artifact['name'] for artifact in inputs.ARTIFACTS], ['mountpoint', 'rclone', 'novnc'])
        for artifact in inputs.ARTIFACTS:
            self.assertRegex(artifact['sha256'], inputs.archive_retry.SHA256)


if __name__ == '__main__':
    unittest.main()
