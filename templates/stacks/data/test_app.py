# SPDX-License-Identifier: Apache-2.0
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from app import initialize, result
from database import DATABASE, connect


class Inventory(unittest.TestCase):
    def test_query_reads_stored_changes_and_initialization_preserves_them(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / DATABASE.name
            initialize(path)
            with closing(connect(path, readonly=False)) as database:
                database.execute("UPDATE inventory SET quantity=7 WHERE item='pears'")
                database.commit()
            initialize(path)
            self.assertEqual(
                result("SELECT item, quantity FROM inventory ORDER BY item", path),
                {"columns": ["item", "quantity"], "rows": [("apples", 3), ("pears", 7)]},
            )

    def test_preview_connection_rejects_writes(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / DATABASE.name
            initialize(path)
            with self.assertRaises(Exception):
                result("DELETE FROM inventory", path)
            self.assertEqual(result("SELECT COUNT(*) FROM inventory", path)["rows"], [(2,)])
