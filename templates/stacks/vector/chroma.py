# SPDX-License-Identifier: Apache-2.0
"""Connect to the native Chroma server with explicit sample vectors and local persistence."""
import chromadb
from chromadb.errors import NotFoundError

command = [".venv/bin/chroma", "run", "--host", "127.0.0.1", "--port", "8001", "--path", ".hermitbox/chroma"]
environment = {"ANONYMIZED_TELEMETRY": "False"}
_client = None
_collection = None


def client():
    global _client
    if _client is None:
        _client = chromadb.HttpClient(host="127.0.0.1", port=8001)
    return _client


def ready():
    from urllib import request
    with request.build_opener(request.ProxyHandler({})).open('http://127.0.0.1:8001/api/v2/heartbeat', timeout=2) as response:
        response.read()


def open_collection():
    global _collection
    try:
        _collection = client().get_collection("hermitbox_samples", embedding_function=None)
        return False
    except NotFoundError:
        _collection = client().create_collection("hermitbox_samples", embedding_function=None)
        return True


def store(rows, removed):
    if rows:
        _collection.upsert(ids=[key for key, _, _ in rows], embeddings=[v for _, _, v in rows],
                           metadatas=[{"title": title} for _, title, _ in rows])
    if removed:
        _collection.delete(ids=removed)


def nearest(vector):
    if _collection.count() == 0:
        return []
    hits = _collection.query(query_embeddings=[vector], n_results=1, include=["metadatas"])
    return [(entry or {}).get("title") or key for key, entry in zip(hits["ids"][0], hits["metadatas"][0])]
