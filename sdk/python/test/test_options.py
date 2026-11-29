# SPDX-License-Identifier: Apache-2.0
"""The client's URL and key: passed, read from the environment, or read from the file the
installer saved."""
import json
import os
import tempfile
import unittest
from unittest import mock

import httpx

from hermitbox import Hermitbox


class Options(unittest.TestCase):
    def test_environment_is_the_default(self):
        seen = []

        def answer(request):
            seen.append(request)
            return httpx.Response(200, json={'sandboxes': []})

        environment = {'HERMITBOX_API_URL': 'https://sandboxes.example.com', 'HERMITBOX_API_KEY': 'hermitbox_from_environment'}
        with mock.patch.dict(os.environ, environment):
            with Hermitbox(transport=httpx.MockTransport(answer)) as client:
                try:
                    client.sandboxes()
                except Exception:
                    pass
        self.assertTrue(str(seen[0].url).startswith('https://sandboxes.example.com/'))
        self.assertEqual(seen[0].headers['authorization'], 'Bearer hermitbox_from_environment')

    def test_passed_values_win(self):
        with mock.patch.dict(os.environ, {'HERMITBOX_API_URL': 'https://ignored.example.com', 'HERMITBOX_API_KEY': 'x'}):
            client = Hermitbox(url='https://passed.example.com', key='hermitbox_passed')
        self.assertEqual(client._url, 'https://passed.example.com')

    def test_missing_says_what_to_set(self):
        absent = os.path.join(tempfile.gettempdir(), 'hermitbox-absent.json')
        with mock.patch.dict(os.environ, {'HERMITBOX_CONFIG': absent}, clear=True):
            with self.assertRaisesRegex(ValueError, 'set HERMITBOX_API_URL and HERMITBOX_API_KEY'):
                Hermitbox()

    def saved(self, mode=0o600):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = os.path.join(directory.name, 'client.json')
        with open(path, 'w', encoding='utf-8') as file:
            json.dump({'url': 'http://127.0.0.1:8082', 'key': 'hermitbox_saved'}, file)
        os.chmod(path, mode)
        return path

    def test_saved_credentials_are_read(self):
        with mock.patch.dict(os.environ, {'HERMITBOX_CONFIG': self.saved()}, clear=True):
            client = Hermitbox()
        self.assertEqual((client._url, client._key), ('http://127.0.0.1:8082', 'hermitbox_saved'))

    def test_saved_key_never_goes_to_another_url(self):
        environment = {'HERMITBOX_CONFIG': self.saved(), 'HERMITBOX_API_URL': 'https://elsewhere.example.com'}
        with mock.patch.dict(os.environ, environment, clear=True):
            with self.assertRaisesRegex(ValueError, 'set HERMITBOX_API_URL'):
                Hermitbox()

    def test_saved_file_others_can_read_is_refused(self):
        with mock.patch.dict(os.environ, {'HERMITBOX_CONFIG': self.saved(0o644)}, clear=True):
            with self.assertRaisesRegex(ValueError, 'owner-only'):
                Hermitbox()


if __name__ == '__main__':
    unittest.main()
