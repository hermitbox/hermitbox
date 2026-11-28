# SPDX-License-Identifier: Apache-2.0
import os
from pathlib import Path
import pwd
import tempfile
import tracemalloc
import unittest

from database import connect, query, server


class MySQLProject(unittest.TestCase):
    def test_source_query_and_persistent_writes(self):
        with tempfile.TemporaryDirectory(dir=".") as folder:
            home = Path(folder)
            with server(home):
                if os.geteuid() == 0:
                    self.assertEqual((home / "data/ibdata1").stat().st_uid, pwd.getpwnam("mysql").pw_uid)
                rows = query(Path("query.sql").read_text(), home)
                self.assertEqual(rows["rows"], [("apples", 3), ("pears", 5)])
                # An explicit LIMIT overrides MySQL's session limit. The client still streams at most 100 rows into memory.
                sql = """WITH RECURSIVE series(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM series WHERE n<512)
                         SELECT REPEAT('x', 16384) FROM series LIMIT 512"""
                tracemalloc.start()
                try:
                    self.assertEqual(len(query(sql, home)["rows"]), 100)
                    self.assertLess(tracemalloc.get_traced_memory()[1], 5 * 1024 * 1024)
                finally:
                    tracemalloc.stop()
                with connect(home) as session, session.cursor() as cursor:
                    cursor.execute("UPDATE inventory SET quantity=8 WHERE item='pears'")
                    cursor.execute("DELETE FROM inventory WHERE item='apples'")
                    session.commit()
            with server(home):
                self.assertEqual(query("SELECT quantity FROM inventory WHERE item='pears'", home)["rows"], [(8,)])
                self.assertEqual(query("SELECT COUNT(*) FROM inventory WHERE item='apples'", home)["rows"], [(0,)])


if __name__ == "__main__":
    unittest.main()
