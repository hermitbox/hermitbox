# SPDX-License-Identifier: Apache-2.0
"""Use Qdrant's HTTP collection, points and similarity endpoints on loopback."""
import json
from http import HTTPStatus
from urllib import error, request

port = 6333
url = f"http://127.0.0.1:{port}"
collection = "/collections/hermitbox_samples"
release = "https://github.com/qdrant/qdrant/releases/download/v1.20.2/qdrant-{}-unknown-linux-musl.tar.gz"
archives = {
    "x86_64": (release.format("x86_64"), "7c3e956b97830a9faa6391540330380c2fa4aa2f92df99bd8d1880a703b922af"),
    "aarch64": (release.format("aarch64"), "c0c16a08440213b89facfbd2dd3cf4cd6fa222c1260b057a0ea77b41a75774c0"),
}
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
        if exc.code != HTTPStatus.NOT_FOUND:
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
