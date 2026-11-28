# SPDX-License-Identifier: Apache-2.0
from html.parser import HTMLParser
from pathlib import Path
import unittest


class Title(HTMLParser):
    def handle_starttag(self, tag, attrs):
        if tag == "title":
            self.has_title = True


class Page(unittest.TestCase):
    def test_homepage_has_a_title(self):
        page = Title()
        page.feed(Path("public/index.html").read_text(encoding="utf-8"))
        self.assertTrue(page.has_title)
