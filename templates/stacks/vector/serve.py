# SPDX-License-Identifier: Apache-2.0
"""Run the database and the editable preview together for the lifetime of this fork."""
import os
import signal
import socket
import subprocess
import sys
import time

import database

port = 6333 if database.command[0].endswith("qdrant") else 8001
with socket.socket() as check:
    # A just-stopped database can leave its own connections in TIME_WAIT.
    check.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    check.bind(("127.0.0.1", port))


def stop(_signal, _frame):
    raise SystemExit(0)


signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
children = []
try:
    db = subprocess.Popen(database.command, env={**os.environ, **database.environment})
    children.append(db)
    deadline = time.monotonic() + 60
    while db.poll() is None:
        try:
            database.ready()
            break
        except (OSError, ValueError):
            if time.monotonic() >= deadline:
                raise RuntimeError("Vector database did not become ready")
            time.sleep(0.15)
    if db.poll() is not None:
        raise RuntimeError("Vector database exited during startup")
    web = subprocess.Popen([sys.executable, "-m", "uvicorn", "app:app", "--host", "127.0.0.1",
                            "--port", "8000", "--reload"])
    children.append(web)
    while all(proc.poll() is None for proc in children):
        time.sleep(0.2)
    raise SystemExit(next(proc.returncode or 1 for proc in children if proc.poll() is not None))
finally:
    for proc in reversed(children):
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
