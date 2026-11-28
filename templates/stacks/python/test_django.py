# SPDX-License-Identifier: Apache-2.0
import unittest
import app
from django.test import Client


class Routes(unittest.TestCase):
    def test_index(self):
        response = Client().get("/")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["framework"], "Django")
