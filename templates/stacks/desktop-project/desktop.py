# SPDX-License-Identifier: Apache-2.0
"""Run the native desktop, scoped noVNC transport, and the project note preview."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import secrets
import signal
import subprocess
import sys
import time
from urllib.parse import urlsplit

runtime = Path(".hermitbox/desktop").resolve()
tools = Path(os.environ["HERMITBOX_TOOL_DIRECTORY"])
environment = {**os.environ, "FONTCONFIG_FILE": "/opt/base/share/fontconfig/fonts.conf",
               "XDG_DATA_DIRS": "/opt/base/share:/usr/local/share:/usr/share"}
children = []


class NotePreview(BaseHTTPRequestHandler):
    def do_GET(self):
        if urlsplit(self.path).path != "/":
            self.send_error(404)
            return
        content = Path("notes.txt").read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(content)


def start(*argv, env=environment):
    child = subprocess.Popen(argv, env=env)
    children.append(child)


def wait_for(command):
    for _ in range(200):
        if any(child.poll() is not None for child in children):
            raise RuntimeError("A desktop program exited before readiness")
        probe = subprocess.run(command, env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if probe.returncode == 0:
            return
        time.sleep(0.05)
    raise RuntimeError("The desktop did not become ready")


def stop(_signal, _frame):
    raise SystemExit(0)


signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
try:
    display = environment["DISPLAY"]
    auth = environment["XAUTHORITY"]
    width = int(environment.get("HERMITBOX_DESKTOP_WIDTH", "1280"))
    height = int(environment.get("HERMITBOX_DESKTOP_HEIGHT", "720"))
    if not (64 <= width <= 8192 and 64 <= height <= 8192):
        raise ValueError("Desktop size must be between 64 and 8192 pixels")
    subprocess.run(["xauth", "-f", auth, "add", display, ".", secrets.token_hex(16)], env=environment, check=True)
    (tools / "tokens").touch(mode=0o600)
    start("/opt/base/bin/Xvnc", display, "-geometry", f"{width}x{height}", "-depth", "24", "-nolisten", "tcp",
          "-auth", auth, "-localhost", "-interface", "127.0.0.1", "-rfbport", environment["HERMITBOX_VNC_PORT"],
          "-SecurityTypes", "None", "-NeverShared=0", "-AlwaysShared=1")
    wait_for(["xdotool", "getmouselocation"])
    start("jwm", "-f", str(Path("jwm.xml").resolve()))
    start(sys.executable, "web.py", "--web", str(runtime / "noVNC-1.7.0"), "--token-plugin",
          "policy.ExpiringTokenFile", "--token-source", str(tools / "tokens"),
          "127.0.0.1:" + environment["HERMITBOX_DESKTOP_PORT"], env={**environment, "PYTHONPATH": str(runtime / "web-python")})
    start(sys.executable, "editor.py")
    wait_for(["xdotool", "search", "--class", "^HermitboxNotes$"])
    with ThreadingHTTPServer(("127.0.0.1", int(os.getenv("PORT", "8000"))), NotePreview) as web:
        web.timeout = 0.25
        while all(child.poll() is None for child in children):
            web.handle_request()
        raise RuntimeError("A desktop program exited")
finally:
    for child in reversed(children):
        if child.poll() is None:
            child.terminate()
    for child in reversed(children):
        try:
            child.wait(3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
