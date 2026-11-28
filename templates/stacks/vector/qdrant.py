# SPDX-License-Identifier: Apache-2.0
"""Use Qdrant's HTTP collection, points and similarity endpoints on loopback."""
import json
from urllib import error, request

url = "http://127.0.0.1:6333"
collection = "/collections/hermitbox_samples"
command = [".hermitbox/bin/qdrant"]
environment = {"QDRANT__SERVICE__HOST": "127.0.0.1", "QDRANT__STORAGE__STORAGE_PATH": ".hermitbox/qdrant",
               "QDRANT__TELEMETRY_DISABLED": "true"}
client = request.build_opener(request.ProxyHandler({}))


def call(path, method="GET", body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = request.Request(url + path, data=data, headers={"Content-Type": "application/json"}, method=method)
    with client.open(req, timeout=5) as response:
        return response.read()


def ready():
    call("/readyz")


def open_collection():
    try:
        call(collection)
        return False
    except error.HTTPError as exc:
        if exc.code != 404:
            raise
    call(collection, "PUT", {"vectors": {"size": 3, "distance": "Euclid"}})
    return True


def store(rows, removed):
    if rows:
        call(collection + "/points?wait=true", "PUT", {"points": [
            {"id": key, "vector": vector, "payload": {"title": title}} for key, title, vector in rows]})
    if removed:
        call(collection + "/points/delete?wait=true", "POST", {"points": removed})


def nearest(vector):
    response = json.loads(call(collection + "/points/query", "POST",
                               {"query": vector, "limit": 1, "with_payload": True}))
    return [(hit.get("payload") or {}).get("title") or str(hit["id"]) for hit in response["result"]["points"]]
