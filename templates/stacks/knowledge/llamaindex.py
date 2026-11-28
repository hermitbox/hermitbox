# SPDX-License-Identifier: Apache-2.0
"""Search a LlamaIndex vector store with local TF–IDF representations of the sample documents."""
import math
import re
from collections import Counter

from llama_index.core import VectorStoreIndex
from llama_index.core.embeddings import BaseEmbedding
from llama_index.core.schema import TextNode


def words(text):
    return re.findall(r"[^\W_]+", text.lower())


class CorpusEmbedding(BaseEmbedding):
    terms: list[str]
    weights: list[float]

    def _get_text_embedding(self, text):
        counts = Counter(words(text))
        return [counts[term] * weight for term, weight in zip(self.terms, self.weights)]

    def _get_query_embedding(self, query):
        return self._get_text_embedding(query)

    async def _aget_query_embedding(self, query):
        return self._get_query_embedding(query)


def search(query, documents):
    texts = [doc["title"] + "\n" + doc["text"] for doc in documents]
    frequencies = Counter(term for text in texts for term in set(words(text)))
    if not set(words(query)).intersection(frequencies):
        return []
    terms = sorted(frequencies)
    weights = [1 + math.log((1 + len(texts)) / (1 + frequencies[term])) for term in terms]
    embedding = CorpusEmbedding(terms=terms, weights=weights)
    nodes = [TextNode(id_=str(i), text=text) for i, text in enumerate(texts) if words(text)]
    index = VectorStoreIndex(nodes=nodes, embed_model=embedding)
    return [documents[int(hit.node.node_id)] for hit in index.as_retriever(similarity_top_k=5).retrieve(query)
            if hit.score is not None and hit.score > 0]
