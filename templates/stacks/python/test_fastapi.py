# SPDX-License-Identifier: Apache-2.0
import unittest
from fastapi.testclient import TestClient
from app import app


class Routes(unittest.TestCase):
    def test_index(self):
        with TestClient(app) as client:
            response = client.get("/")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["framework"], "FastAPI")
