# SPDX-License-Identifier: Apache-2.0
"""Search and edit the local corpus. Each request uses the current project files."""
import json
from html import escape
from pathlib import Path

from starlette.applications import Starlette
from starlette.responses import HTMLResponse, JSONResponse
from starlette.routing import Route

from pipeline import search

corpus = Path(__file__).with_name("documents.json")


def preview(request):
    query = request.query_params.get("q", "")
    hits = search(query, json.loads(corpus.read_text()))
    if request.url.path.endswith("/search"):
        return JSONResponse({"query": query, "results": hits})
    entries = "".join(f'<li><strong>{escape(hit["title"])}</strong> {escape(hit["text"])}</li>' for hit in hits)
    return HTMLResponse(
        '<!doctype html><meta charset="utf-8"><title>Project search</title><h1>Project search</h1>'
        f'<form><label>Search documents <input name="q" value="{escape(query, quote=True)}"></label>'
        '<button>Search</button></form>'
        + (f"<ul>{entries}</ul>" if entries else "<p>Try bicycle, garden or astronomy.</p>")
    )


app = Starlette(routes=[Route("/", preview), Route("/search", preview)])
