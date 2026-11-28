# SPDX-License-Identifier: Apache-2.0
"""Wait for the authenticated notebook API on the fork's loopback connection."""
import json
import os
import time
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener

client = build_opener(ProxyHandler({}))
port = int(os.environ.get("PORT", "8000"))
base = os.environ.get("HERMITBOX_PREVIEW_PATH", "").rstrip("/")
api = f"http://127.0.0.1:{port}{base}/api/contents/analysis.ipynb?content=0"
while True:
    try:
        token = Path(".hermitbox/jupyter/access-token").read_text()
        req = Request(api, headers={"Authorization": "token " + token})
        with client.open(req, timeout=2) as response:
            if json.load(response).get("type") == "notebook":
                break
    except (OSError, ValueError):
        pass
    time.sleep(0.25)
