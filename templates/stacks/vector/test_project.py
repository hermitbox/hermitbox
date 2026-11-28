# SPDX-License-Identifier: Apache-2.0
"""Exercise the fork's real server and seeded similarity endpoint."""
import json
import subprocess
import sys
import time
import unittest
from urllib import error, request


class Search(unittest.TestCase):
    def test_real_database(self):
        client = request.build_opener(request.ProxyHandler({}))
        server = subprocess.Popen([sys.executable, "serve.py"])
        try:
            deadline = time.monotonic() + 90
            while server.poll() is None:
                try:
                    with client.open("http://127.0.0.1:8000/nearest?v=1,0,0", timeout=8) as result:
                        self.assertEqual(json.load(result)["nearest"], ["Sun terrace"])
                        return
                except (error.URLError, TimeoutError):
                    if time.monotonic() > deadline:
                        self.fail("The vector query did not become ready")
                    time.sleep(0.25)
            self.fail("The vector service exited before its seed could be queried")
        finally:
            server.terminate()
            server.wait(12)
