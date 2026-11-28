# SPDX-License-Identifier: Apache-2.0
import argparse
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from urllib.parse import urlsplit

from database import DATABASE, connect


def initialize(path=DATABASE):
    with closing(connect(path, readonly=False)) as database:
        database.execute("CREATE TABLE IF NOT EXISTS inventory (item VARCHAR PRIMARY KEY, quantity INTEGER NOT NULL)")
        database.execute("INSERT INTO inventory VALUES ('apples', 3), ('pears', 5) ON CONFLICT (item) DO NOTHING")
        database.commit()


def result(sql, path=DATABASE):
    with closing(connect(path, readonly=True)) as database:
        cursor = database.execute(sql)
        return {"columns": [column[0] for column in cursor.description], "rows": cursor.fetchmany(100)}


class QueryPreview(BaseHTTPRequestHandler):
    def do_GET(self):
        if urlsplit(self.path).path != "/":
            self.send_error(404)
            return
        try:
            body = json.dumps(result(Path("query.sql").read_text(encoding="utf-8")), default=str).encode()
        except Exception as error:
            self.log_error("Project query failed: %s", error)
            self.send_error(500, "Project query failed")
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["init", "query", "serve"])
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()
    if args.command == "init":
        initialize()
    elif args.command == "query":
        print(json.dumps(result(Path("query.sql").read_text(encoding="utf-8")), default=str))
    else:
        ThreadingHTTPServer(("0.0.0.0", args.port), QueryPreview).serve_forever()
