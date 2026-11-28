# SPDX-License-Identifier: Apache-2.0
import json
import unittest
from pathlib import Path

from pipeline import search


class Retrieval(unittest.TestCase):
    def test_matches_project_documents(self):
        docs = json.loads(Path("documents.json").read_text())
        self.assertEqual(search("bicycle", docs)[0]["title"], "Bicycle maintenance")
        self.assertEqual(search("unmentionedword", docs), [])
        self.assertEqual(search("?", docs), [])
        docs[0] = {"title": "Updated note", "text": "waterwheel"}
        self.assertEqual(search("waterwheel", docs), [docs[0]])
