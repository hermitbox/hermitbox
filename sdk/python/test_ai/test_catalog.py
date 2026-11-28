# SPDX-License-Identifier: Apache-2.0
"""Check truncation, directory scope and that a streaming file is closed on every read."""
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from hermitbox.ai.catalog import sandbox_tools
from hermitbox.generated.defaults import SDK_DEFAULTS


class Catalog(unittest.IsolatedAsyncioTestCase):
    async def test_results_are_bounded_and_scoped(self):
        limit = SDK_DEFAULTS["fileChunkBytes"]
        closed = []
        async def chunks(path):
            try:
                yield b"a" * (limit - 1)
                yield "é!".encode()
                self.fail("read past the limit")
            finally:
                closed.append(path)
        files = SimpleNamespace(read_stream=chunks, write=AsyncMock(), list=AsyncMock(), grep=AsyncMock())
        box = SimpleNamespace(files=files)
        tools = {tool.name: tool for tool in sandbox_tools(box, cwd="project")}
        read = await tools["sandbox_read"].execute({"path":"hello.txt"})
        self.assertEqual((read["text"], read["truncated"], read["path"]), ("a" * (limit-1), True, "project/hello.txt"))
        self.assertEqual(closed, ["project/hello.txt"])
        self.assertEqual(await tools["sandbox_write"].execute({"path":"result","text":"ok"}), {"written":True})
        files.write.assert_awaited_once_with("project/result","ok")
        files.list.return_value = [{"name":"first"}, {"name":"b"*limit}]
        listing = await tools["sandbox_list_files"].execute({})
        self.assertTrue(listing["truncated"])
        self.assertEqual(listing["entries"], [{"name":"first"}])
        files.list.assert_awaited_once_with("project")
        files.grep.return_value = [{"path":"project/note","line":1}]
        self.assertEqual(await tools["sandbox_search"].execute({"pattern":"ok"}),
                         {"entries":[{"path":"note","line":1}]})
        files.grep.assert_awaited_once_with("ok", paths=["project"])
        files.grep.return_value = [{"path":"project-other/note","line":1}]
        self.assertIn("error", await tools["sandbox_search"].execute({"pattern":"ok"}))
