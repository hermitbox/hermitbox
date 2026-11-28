# SPDX-License-Identifier: Apache-2.0
"""Run one private MySQL server per project and preserve its data on restart."""
from contextlib import contextmanager
import fcntl
import os
import pwd
import stat
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

import pymysql

HOME = Path(".hermitbox/mysql")
OPTIONS = ["mysqld", "--no-defaults", "--skip-networking", "--mysqlx=OFF",
           "--skip-log-bin", "--performance-schema=OFF", "--innodb-buffer-pool-size=32M",
           "--innodb-redo-log-capacity=16M", "--secure-file-priv=NULL"]


def connect(home=HOME):
    return pymysql.connect(unix_socket=str(home.resolve() / "server.sock"), user="root",
                           database="hermitbox", connect_timeout=2, read_timeout=8, charset="utf8mb4")


@contextmanager
def server(home=HOME):
    home = home.resolve()
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    root = os.geteuid() == 0
    if root:
        user = pwd.getpwnam("mysql")
        # Engines may mount /data owner-only. Allow the daemon to traverse its project ancestors.
        project = Path.cwd().resolve()
        for parent in reversed(home.parents):
            if not parent.is_relative_to(project):
                continue
            info = parent.stat()
            if info.st_mode & stat.S_IXOTH or info.st_uid == user.pw_uid:
                continue
            if info.st_gid != user.pw_gid:
                if info.st_mode & stat.S_IRWXG:
                    raise PermissionError(f"The mysql group cannot traverse {parent}")
                os.chown(parent, -1, user.pw_gid)
            if not info.st_mode & stat.S_IXGRP:
                parent.chmod(stat.S_IMODE(info.st_mode) | stat.S_IXGRP)
        shutil.chown(home, user="mysql", group="mysql")
    flags = OPTIONS + [f"--tmpdir={home}"] + (["--user=mysql"] if root else [])
    with (home / "server.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        data = home / "data"
        if not data.exists():
            stage = Path(tempfile.mkdtemp(dir=home, prefix="initial-"))
            try:
                if root:
                    shutil.chown(stage, user="mysql", group="mysql")
                seed = home / "seed.sql"
                shutil.copyfile(Path(__file__).with_name("seed.sql"), seed)
                if root:
                    shutil.chown(seed, user="mysql", group="mysql")
                subprocess.run(flags + ["--initialize-insecure", f"--datadir={stage}",
                                        f"--init-file={seed}"], check=True)
                stage.rename(data)
            finally:
                shutil.rmtree(stage, ignore_errors=True)
        command = flags + [f"--datadir={data}", f"--socket={home / 'server.sock'}",
                           f"--pid-file={home / 'server.pid'}"]
        process = subprocess.Popen(command)
        try:
            deadline = time.monotonic() + 60
            while process.poll() is None:
                try:
                    with connect(home) as session, session.cursor() as cursor:
                        cursor.execute("SELECT 1")
                    break
                except pymysql.OperationalError:
                    if time.monotonic() >= deadline:
                        raise RuntimeError("MySQL did not become ready")
                    time.sleep(0.15)
            if process.poll() is not None:
                raise RuntimeError(f"MySQL exited during startup with {process.returncode}")
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


def query(sql, home=HOME):
    with connect(home) as session, session.cursor(pymysql.cursors.SSCursor) as cursor:
        cursor.execute("SET SESSION SQL_SELECT_LIMIT=100, MAX_EXECUTION_TIME=5000")
        cursor.execute("START TRANSACTION READ ONLY")
        cursor.execute(sql)
        if cursor.description is None:
            raise ValueError("The preview query must return a result set")
        return {"columns": [field[0] for field in cursor.description], "rows": list(cursor.fetchmany(100))}
