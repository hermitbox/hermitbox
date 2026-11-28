# SPDX-License-Identifier: Apache-2.0
"""Search three-dimensional sample vectors. Edits affect this project's seeded points."""
import hashlib
import json
import math
import threading
import uuid
from pathlib import Path

from starlette.applications import Starlette
from starlette.responses import HTMLResponse, JSONResponse
from starlette.routing import Route

import database

guard = threading.Lock()
marker = Path(".hermitbox/vector-seed.json")
initialized = False


def synchronize():
    global initialized
    marker.parent.mkdir(exist_ok=True)
    if not initialized:
        created = database.open_collection()
        if created:
            marker.unlink(missing_ok=True)
        initialized = True
    source = Path("vectors.json").read_bytes()
    digest = hashlib.sha256(source).hexdigest()
    previous = json.loads(marker.read_text()) if marker.is_file() else {}
    if digest == previous.get("digest"):
        return
    rows = [(str(uuid.uuid5(uuid.NAMESPACE_URL, "hermitbox/vector/" + entry["id"])), entry["title"], entry["vector"])
            for entry in json.loads(source)]
    ids = {key for key, _, _ in rows}
    database.store(rows, sorted(set(previous.get("ids", [])) - ids))
    temp = marker.with_suffix(".tmp")
    temp.write_text(json.dumps({"digest": digest, "ids": sorted(ids)}))
    temp.replace(marker)


def preview(req):
    with guard:
        synchronize()
        if req.url.path.endswith("/nearest"):
            try:
                vector = [float(n) for n in req.query_params.get("v", "1,0,0").split(",")]
                if len(vector) != 3 or not all(math.isfinite(n) for n in vector):
                    raise ValueError
            except ValueError:
                return JSONResponse({"error": "Supply three finite numbers in v"}, status_code=400)
            return JSONResponse({"nearest": database.nearest(vector)})
    return HTMLResponse(Path("public/index.html").read_text())


app = Starlette(routes=[Route("/", preview), Route("/nearest", preview)])
