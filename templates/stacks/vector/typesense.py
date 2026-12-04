# SPDX-License-Identifier: Apache-2.0
"""Use Typesense's HTTP collection, document and vector search endpoints on loopback."""
import json
from http import HTTPStatus
from pathlib import Path
from urllib import error, parse, request

port = 8108
url = f"http://127.0.0.1:{port}"
name = "hermitbox_samples"
collection = f"/collections/{name}"
release = "https://dl.typesense.org/releases/30.2/typesense-server-30.2-linux-{}.tar.gz"
archives = {
    "x86_64": (release.format("amd64"), "cd791605e7c6cc7be457794f534cd4b9f9d361781adb10e40020efc22840ebc3"),
    "aarch64": (release.format("arm64"), "a9b9d6e2927c863900306290e8532c17f66bdff34ef2ad043b24ed4ccec8a6bc"),
}
storage = Path(".hermitbox/typesense")
storage.mkdir(parents=True, exist_ok=True)
# Typesense requires a key; both of its listeners stay on loopback inside this fork.
key = "hermitbox-local"
command = [".hermitbox/bin/typesense-server", "--data-dir", str(storage), "--api-key", key, "--api-address",
           "127.0.0.1", "--api-port", str(port), "--peering-address", "127.0.0.1", "--enable-cors=false"]
environment = {}
client = request.build_opener(request.ProxyHandler({}))


def call(path, method="GET", body=None, lines=None):
    data = json.dumps(body).encode() if body is not None else None
    if lines is not None:
        data = "\n".join(json.dumps(line) for line in lines).encode()
    req = request.Request(url + path, data=data, method=method,
                          headers={"Content-Type": "application/json", "X-TYPESENSE-API-KEY": key})
    with client.open(req, timeout=5) as response:
        return response.read()


def ready():
    call("/health")


def open_collection():
    try:
        call(collection)
        return False
    except error.HTTPError as exc:
        if exc.code != HTTPStatus.NOT_FOUND:
            raise
    call("/collections", "POST", {"name": name, "fields": [
        {"name": "title", "type": "string", "optional": True},
        {"name": "vector", "type": "float[]", "num_dim": 3}]})
    return True


def store(rows, removed):
    if rows:
        results = call(collection + "/documents/import?action=upsert", "POST",
                       lines=[{"id": point, "title": title, "vector": vector} for point, title, vector in rows])
        failed = [result for result in map(json.loads, results.splitlines()) if not result.get("success")]
        if failed:
            raise ValueError(f"Typesense rejected points: {failed}")
    if removed:
        ids = ",".join(f"`{point}`" for point in removed)
        call(collection + "/documents?" + parse.urlencode({"filter_by": f"id:[{ids}]"}), "DELETE")


def nearest(vector):
    search = {"collection": name, "q": "*", "per_page": 1, "exclude_fields": "vector",
              "vector_query": f"vector:({json.dumps(vector)}, k:1)"}
    response = json.loads(call("/multi_search", "POST", {"searches": [search]}))["results"][0]
    if "error" in response:
        raise ValueError(response["error"])
    return [hit["document"].get("title") or hit["document"]["id"] for hit in response["hits"]]
