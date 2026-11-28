# SPDX-License-Identifier: Apache-2.0
"""Serve the current query.sql from the fork's local MySQL database."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import signal
from urllib.parse import urlsplit

from database import query, server


class Preview(BaseHTTPRequestHandler):
    def do_GET(self):
        if urlsplit(self.path).path != "/":
            self.send_error(404)
            return
        try:
            result = query(Path("query.sql").read_text(encoding="utf-8"))
        except Exception as error:
            self.log_error("MySQL query failed: %s", error)
            self.send_error(500, "Project query failed")
            return
        payload = json.dumps(result, default=str).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)


def stop(_signal, _frame):
    raise SystemExit(0)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    with server() as db, ThreadingHTTPServer(("127.0.0.1", int(os.getenv("PORT", "8000"))), Preview) as web:
        web.timeout = 0.25
        while db.poll() is None:
            web.handle_request()
        raise SystemExit(db.returncode or 1)
