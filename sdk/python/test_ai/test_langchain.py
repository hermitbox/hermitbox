# SPDX-License-Identifier: Apache-2.0
"""Run a real LangChain/LangGraph agent against a scripted chat model."""
import json
from pathlib import Path
import runpy
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, ToolMessage
from langgraph.func import entrypoint
from hermitbox.ai.langchain import hermitbox_tools


class Graph(unittest.IsolatedAsyncioTestCase):
    async def test_graph_streams_output_from_the_selected_task(self):
        async def events():
            yield {"type": "stdout", "data": "tested", "truncated": False}
            yield {"type": "exit", "code": 0}

        process = SimpleNamespace(id="test-process", run_events=events, kill=AsyncMock())
        box = SimpleNamespace(spawn=AsyncMock(return_value=process))
        command = ["project-test", "--offline"]
        tool, = hermitbox_tools(box, commands=[command], allow=["sandbox_run"])

        @entrypoint()
        async def check(_):
            result = await tool.ainvoke({"command": command})
            self.assertEqual(result["code"], 0)
            self.assertEqual(result["stdout"], "tested")
            return result

        frames = [frame async for frame in check.astream({}, stream_mode="custom")]
        self.assertEqual(frames, [{"id": "test-process", "stream": "stdout", "data": "tested"}])
        process.kill.assert_not_awaited()

    async def test_graph_supplies_the_bound_file_to_the_next_turn(self):
        paths = []
        offered = []
        async def read(path):
            paths.append(path)
            yield b"Build instructions"
        box = SimpleNamespace(files=SimpleNamespace(read_stream=read))
        class Scripted(FakeMessagesListChatModel):
            def bind_tools(self, tools, **kwargs):
                offered.append([tool.name for tool in tools])
                return self

        model = Scripted(responses=[
            AIMessage(content="", tool_calls=[{"name":"sandbox_read","args":{"path":"notes.txt"},"id":"read-1","type":"tool_call"}]),
            AIMessage(content="Read it."),
        ])
        tools = hermitbox_tools(box, read_only=True, cwd="project", allow=["sandbox_read","sandbox_write"])
        self.assertEqual([tool.name for tool in tools], ["sandbox_read"])
        self.assertEqual(await tools[0].ainvoke({"path":"../bad"}), {"error":"Expected a path inside the selected sandbox directory"})
        example = Path(__file__).resolve().parents[3] / "examples/ai-langchain/read_project.py"
        result = await runpy.run_path(str(example))["read_project"](model, box)
        messages = result["messages"]
        self.assertEqual(messages[-1].content, "Read it.")
        self.assertEqual(json.loads(next(msg.content for msg in messages if isinstance(msg, ToolMessage))),
                         {"text":"Build instructions"})
        self.assertEqual(paths, ["project/notes.txt"])
        self.assertTrue(offered and all(names == ["sandbox_read"] for names in offered))
