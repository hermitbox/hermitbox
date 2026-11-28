# SPDX-License-Identifier: Apache-2.0
"""A LangGraph normalizes a query, branches on emptiness and searches a local FTS5 corpus."""
import re
import sqlite3
from typing import TypedDict

from langgraph.graph import END, START, StateGraph


class Search(TypedDict, total=False):
    query: str
    documents: list[dict[str, str]]
    terms: list[str]
    results: list[dict[str, str]]


def normalize(state):
    return {"terms": re.findall(r"[^\W_]+", state["query"].lower())[:24], "results": []}


def retrieve(state):
    db = sqlite3.connect(":memory:")
    try:
        db.execute("CREATE VIRTUAL TABLE documents USING fts5(title, body)")
        db.executemany("INSERT INTO documents VALUES (?, ?)",
                       [(item["title"], item["text"]) for item in state["documents"]])
        query = " OR ".join(f'"{term}"' for term in state["terms"])
        rows = db.execute("SELECT title, body FROM documents WHERE documents MATCH ? ORDER BY rank LIMIT 5", (query,))
        return {"results": [{"title": title, "text": text} for title, text in rows]}
    finally:
        db.close()


flow = StateGraph(Search)
flow.add_node("normalize", normalize)
flow.add_node("retrieve", retrieve)
flow.add_edge(START, "normalize")
flow.add_conditional_edges("normalize", lambda state: "retrieve" if state["terms"] else END)
flow.add_edge("retrieve", END)
graph = flow.compile()


def search(query, documents):
    return graph.invoke({"query": query, "documents": documents})["results"]
