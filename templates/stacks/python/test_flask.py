# SPDX-License-Identifier: Apache-2.0
import unittest
from app import app


class Routes(unittest.TestCase):
    def test_index(self):
        response = app.test_client().get("/")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["framework"], "Flask")
