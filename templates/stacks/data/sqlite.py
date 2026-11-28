# SPDX-License-Identifier: Apache-2.0
import sqlite3
from pathlib import Path

DATABASE = Path("project.sqlite")


def connect(path, *, readonly):
    if readonly:
        return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    return sqlite3.connect(path)
