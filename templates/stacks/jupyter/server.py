# SPDX-License-Identifier: Apache-2.0
"""Run JupyterLab with a fresh login for each running fork."""
import os
import secrets
import tempfile
from pathlib import Path

from jupyter_server.serverapp import ServerApp
from traitlets.config import Config

root = Path(__file__).resolve().parent
runtime = root / ".hermitbox" / "jupyter"
runtime.mkdir(mode=0o700, parents=True, exist_ok=True)
token = secrets.token_urlsafe(32)
with tempfile.NamedTemporaryFile("w", dir=runtime, delete=False) as handle:
    handle.write(token)
os.replace(handle.name, runtime / "access-token")

mount = os.environ.get("HERMITBOX_PREVIEW_PATH", "").rstrip("/")
host = os.environ.get("HERMITBOX_PREVIEW_HOST")
config = Config()
config.IdentityProvider.token = token
config.ServerApp.base_url = (mount or "") + "/"
config.ServerApp.default_url = "/lab/tree/analysis.ipynb"
config.ServerApp.root_dir = str(root / "project")
config.ServerApp.ip = "127.0.0.1"
config.ServerApp.port = int(os.environ.get("PORT", "8000"))
config.ServerApp.port_retries = 0
config.ServerApp.open_browser = False
config.ServerApp.log_level = "WARN"
config.ServerApp.cookie_secret = secrets.token_bytes(32)
config.ServerApp.allow_unauthenticated_access = False
config.ServerApp.local_hostnames = ["localhost", *([host] if host else [])]
config.ServerApp.jpserver_extensions = {"jupyterlab": True}


class PreviewServer(ServerApp):
    def init_webapp(self):
        super().init_webapp()
        if not mount:
            return
        find_handler = self.web_app.find_handler

        def mounted(request, **kwargs):
            # The edge removes the fork's prefix from each HTTP or WebSocket request.
            if request.path != mount and not request.path.startswith(mount + "/"):
                request.path = mount + request.path
                request.uri = mount + request.uri
            return find_handler(request, **kwargs)

        self.web_app.find_handler = mounted


if __name__ == "__main__":
    PreviewServer.launch_instance(config=config)
