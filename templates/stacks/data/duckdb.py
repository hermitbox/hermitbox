# SPDX-License-Identifier: Apache-2.0
import duckdb
from pathlib import Path

DATABASE = Path("project.duckdb")


def connect(path, *, readonly):
    return duckdb.connect(str(path), read_only=readonly)
