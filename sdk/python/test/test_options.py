# SPDX-License-Identifier: Apache-2.0
"""The client's URL and key: passed, or read from the environment."""
import os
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
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaisesRegex(ValueError, 'Set HERMITBOX_API_URL and HERMITBOX_API_KEY'):
                Hermitbox()


if __name__ == '__main__':
    unittest.main()
