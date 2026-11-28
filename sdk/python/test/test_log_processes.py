# SPDX-License-Identifier: Apache-2.0
"""Mixed process chunks retain their attribution and UTF-8 boundaries."""
import base64
import unittest
from hermitbox.generated.defaults import SDK_DEFAULTS
from hermitbox.logs import Decoder

class ProcessLogs(unittest.TestCase):
    def test_process_exit_flushes_only_that_process(self):
        reader = Decoder(follow=True)
        def emit(process, stream, data):
            return reader.frame({"type": "chunk", "chunk": {"at": 10, "process": process, "stream": stream,
                "bytes": base64.b64encode(data).decode()}})
        self.assertEqual(emit("one", "stdout", b"\xc3"), [])
        self.assertEqual([(r["process"], r["line"]) for r in emit("two", "stdout", b"A\n")], [("two", "A")])
        self.assertEqual(emit("one", "stdout", b"\xa9"), [])
        self.assertEqual([(r["process"], r["line"]) for r in emit("one", "end", b"")], [("one", "é")])

    def test_an_earlier_agents_chunk_without_a_process_is_read(self):
        chunk = {"at": 1000, "stream": "stdout", "bytes": base64.b64encode(b"before\n").decode()}
        records = Decoder().frame({"type": "replay", "chunks": [chunk]})
        self.assertEqual([(r["process"], r["line"]) for r in records], [(SDK_DEFAULTS["logProcess"], "before")])
